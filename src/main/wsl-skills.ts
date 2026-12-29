import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, opendir, readFile, realpath, rmdir, statfs, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic, writeFileExclusive } from './atomic-file.js'
import { PR_WORKFLOW_SKILL_NAMES, type PrWorkflowSkillName } from './bundled-skills.js'
import { cliHasExplicitEnvOverride, cliSkillsLocations, managedSkillMarker, MANAGED_SKILL_MARKER_FILE, withSkillsLock } from './pr-workflow-skills.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import type { SessionCli } from './session-cli.js'
import { declaredName, validateSkills, type PersonalSkill, type CopyResult } from './wsl-personal-skills.js'
import { validLinuxRoot } from './wsl-location.js'

const helpers = ['delivery-timing.mjs', 'local-check.mjs', 'local-check-queue.mjs', 'local-review.mjs', 'local-review-snapshot.mjs',
  'pr-forge.mjs', 'pr-poll.mjs', 'pr-revision.mjs', 'pr-approve.mjs', 'pr-seat-receipt.mjs', 'pr-verify.mjs'] as const
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const guide = (name: PrWorkflowSkillName) => 'skills/' + name + '/SKILL.md'
const files = [...helpers, ...PR_WORKFLOW_SKILL_NAMES.map(guide)]

export interface WslSkillBundle {
  files: Record<string, string>
  explicitOnly: boolean
}

/** Host side. Only ship the built-in guides and their Node programs, never a CLI home, config or PR state. */
export async function readWslSkillBundle(directory: string, explicitOnly: boolean): Promise<WslSkillBundle> {
  const entries = await Promise.all(files.map(async file => {
    const source = (await readFile(join(directory, file), 'utf8')).replaceAll('\r\n', '\n')
    return [file, source] as const
  }))
  return { files: Object.fromEntries(entries), explicitOnly }
}

async function regular(path: string): Promise<string | null> {
  return readRegularFile(path, async (file, size) => {
    const info = await file.stat()
    if (size > 512 * 1024 || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o022)) {
      throw new Error('Use a regular Linux skill file owned by this user.')
    }
    return (await readSlice(file, 0, size)).toString('utf8')
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

async function directory(path: string, privateFolder = false): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (privateFolder && (info.mode & 0o077))
    || await realpath(path) !== path || (await statfs(path)).type === 0x01021997) {
    throw new Error('Use a Linux skills folder without links.')
  }
}

async function installGuide(skillsDir: string, name: PrWorkflowSkillName, source: string): Promise<boolean> {
  const folder = join(skillsDir, name)
  await directory(folder)
  const file = join(folder, 'SKILL.md')
  const marker = join(folder, MANAGED_SKILL_MARKER_FILE)
  const current = await regular(file)
  const owner = await regular(marker)
  if (current === source) return true
  // Never move an existing Linux skill or replace user edits. In particular, a link must not
  // turn launching a session into a write to a Windows mount or a different CLI's home.
  if (current !== null) {
    if (owner !== managedSkillMarker(name, hash(current))) return false
    await writeFileAtomic(file, source, 0o600, async () => {
      if (await regular(file) !== current) throw new Error('Linux skill changed.')
    })
  } else {
    if (owner !== null) return false
    await writeFileExclusive(file, source)
  }
  await writeFileAtomic(marker, managedSkillMarker(name, hash(source)))
  return true
}

export const bundledGuideHash = (bundle: WslSkillBundle, name: PrWorkflowSkillName) => hash(bundle.files[guide(name)]!)

/** What a guide in this CLI's Linux home holds now. Null when it is missing, linked or not this user's own file. */
export async function installedGuideHash(cli: SessionCli, name: PrWorkflowSkillName, env = process.env, home = homedir()): Promise<string | null> {
  const text = await regular(join(cliSkillsLocations(cli, env, home).skillsDir, name, 'SKILL.md')).catch(() => null)
  return text === null ? null : hash(text)
}

// Workspaces have independent workers. A Linux abstract socket is an exclusive lock which the
// kernel releases on exit, including a killed worker. It has no filesystem entry or stale PID.
async function lockHome(skillsDir: string): Promise<() => void> {
  const name = '\0copilot-desktop-skills-' + hash(skillsDir)
  const deadline = Date.now() + 5_000
  for (;;) {
    const server = createServer(socket => socket.destroy())
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(name, resolve)
      })
      return () => server.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) throw error
      await delay(50)
    }
  }
}

/** Coordinate personal imports and bundled provisioning, including across workspace workers. */
export async function withWslSkillsHome<T>({ baseDir, skillsDir }: ReturnType<typeof cliSkillsLocations>, work: () => Promise<T>, provision = true): Promise<T> {
  if (process.platform !== 'linux') throw new Error('Use native Linux storage.')
  const parent = dirname(baseDir)
  if (!validLinuxRoot(baseDir) || baseDir === '/' || /^\/mnt\/[a-z](\/|$)/i.test(baseDir)
    || await realpath(parent) !== parent || (await statfs(parent)).type === 0x01021997) throw new Error('Invalid Linux CLI home.')
  return withSkillsLock(skillsDir, async () => {
    const release = await lockHome(skillsDir)
    try {
      if (provision) for (const folder of new Set([baseDir, dirname(skillsDir), skillsDir])) await directory(folder)
      return await work()
    } finally { release() }
  })
}

export async function skillNames(root: string, names: Set<string>): Promise<void> {
  const resolved = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!resolved) return
  if (resolved !== root || (await statfs(root)).type === 0x01021997) throw new Error('Use Linux skill folders without links.')
  const listing = await opendir(root)
  let count = 0
  for await (const entry of listing) {
    if (++count > 1000) throw new Error('Too many installed skills to check.')
    names.add(entry.name.toLowerCase())
    if (!entry.isDirectory()) continue
    const path = join(root, entry.name, 'SKILL.md')
    const name = await readRegularFile(path, async (file, size) =>
      size <= 512 * 1024 ? declaredName(await readSlice(file, 0, size)) : undefined).catch(() => undefined)
    if (name) names.add(name.toLowerCase())
  }
}

/** Never replace a directory (even an empty one). Publish the discovery file last, in one exclusive link. */
async function copyPersonalSkill(root: string, skill: PersonalSkill): Promise<void> {
  const folder = join(root, skill.name)
  const created: { path: string; inode: number; dir: boolean }[] = []
  const create = async (path: string, data: string | null) => {
    const parent = dirname(path)
    if (await realpath(parent) !== parent) throw new Error('Linked destination.')
    if (data === null) await mkdir(path, { mode: 0o700 })
    else await writeFile(path, Buffer.from(data, 'base64'), { mode: 0o600, flag: 'wx' })
    const info = await lstat(path)
    if (await realpath(path) !== path || info.uid !== process.getuid?.() || (info.mode & 0o777) !== (data === null ? 0o700 : 0o600)
      || (await statfs(path)).type === 0x01021997 || (data === null ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
      throw new Error('Unsafe destination.')
    }
    created.push({ path, inode: info.ino, dir: data === null })
  }
  try {
    await create(folder, null)
    for (const { path, data } of skill.entries) {
      if (path !== 'SKILL.md') await create(join(folder, path), data)
    }
    const temp = join(folder, '.' + randomUUID())
    await create(temp, skill.entries.find(entry => entry.path === 'SKILL.md')!.data)
    await link(temp, join(folder, 'SKILL.md'))
    await unlink(temp).catch(() => {})
  } catch (error) {
    // Clean only unchanged entries created by this request. Never remove a tree recursively.
    for (const { path, inode, dir } of created.reverse()) {
      if (await realpath(path).catch(() => null) === path && (await lstat(path).catch(() => null))?.ino === inode) {
        await (dir ? rmdir(path) : unlink(path)).catch(() => {})
      }
    }
    throw error
  }
}

export async function importPersonalSkills(skills: PersonalSkill[], explicitOnly: boolean, env = process.env, home = homedir()) {
  validateSkills(skills)
  if (explicitOnly && !cliHasExplicitEnvOverride('copilot', env)) throw new Error('Choose a test Copilot home.')
  const locations = cliSkillsLocations('copilot', env, home)
  const root = locations.skillsDir
  return withWslSkillsHome(locations, async () => {
    const names = new Set<string>()
    await skillNames(root, names)
    await skillNames(join(home, '.agents', 'skills'), names)
    const results: CopyResult[] = []
    for (const skill of skills) {
      if (names.has(skill.name)) { results.push('exists'); continue }
      try {
        await copyPersonalSkill(root, skill)
        results.push('copied')
      } catch { results.push('failed') }
    }
    return results
  })
}

/** Guest side. Run after a successful CLI resolution and before its process starts discovery. */
export async function installWslSkills(cli: SessionCli, bundle: WslSkillBundle, env = process.env, home = homedir()) {
  if (process.platform !== 'linux' || (bundle.explicitOnly && !cliHasExplicitEnvOverride(cli, env))) return
  const locations = cliSkillsLocations(cli, env, home)
  const { baseDir, skillsDir } = locations
  const content = files.map(key => {
    const text = bundle.files[key]
    if (!text || typeof text !== 'string' || text.length > 256 * 1024) throw new Error('Incomplete bundled skills.')
    return text
  })
  return withWslSkillsHome(locations, install)

  async function install() {
    const root = join(baseDir, '.copilot-desktop-workflows')
    // Different Desktop builds can run concurrently. Their helpers and --guide content stay together.
    const tools = join(root, hash(JSON.stringify(content)))
    for (const folder of [root, join(root, 'state'), tools, join(tools, 'skills')]) await directory(folder, true)
    for (const name of PR_WORKFLOW_SKILL_NAMES) await directory(join(tools, 'skills', name))
    for (const key of files) {
      const filename = join(tools, key)
      const expected = bundle.files[key]!
      if (await regular(filename) === null) {
        await writeFileExclusive(filename, expected).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
      }
      if (await regular(filename) !== expected) throw new Error('Linux workflow helper was modified.')
    }
    const installed: PrWorkflowSkillName[] = []
    for (const name of PR_WORKFLOW_SKILL_NAMES) {
      const source = bundle.files[guide(name)]!
      if (await installGuide(skillsDir, name, source).catch(() => false)) installed.push(name)
    }
    return { tools, installed }
  }
}
