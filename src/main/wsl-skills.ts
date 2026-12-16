import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, statfs } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic, writeFileExclusive } from './atomic-file.js'
import { PR_WORKFLOW_SKILL_NAMES, type PrWorkflowSkillName } from './bundled-skills.js'
import { cliHasExplicitEnvOverride, cliSkillsLocations, managedSkillMarker, MANAGED_SKILL_MARKER_FILE, withSkillsLock } from './pr-workflow-skills.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import type { SessionCli } from './session-cli.js'
import { validLinuxRoot } from './wsl-location.js'

const helpers = ['pr-forge.mjs', 'pr-poll.mjs', 'pr-approve.mjs', 'pr-seat-receipt.mjs'] as const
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

/** Guest side. Run after a successful CLI resolution and before its process starts discovery. */
export async function installWslSkills(cli: SessionCli, bundle: WslSkillBundle, env = process.env, home = homedir()) {
  if (process.platform !== 'linux' || (bundle.explicitOnly && !cliHasExplicitEnvOverride(cli, env))) return
  const { baseDir, skillsDir } = cliSkillsLocations(cli, env, home)
  const parent = dirname(baseDir)
  if (!validLinuxRoot(baseDir) || baseDir === '/' || /^\/mnt\/[a-z](\/|$)/i.test(baseDir)
    || await realpath(parent) !== parent || (await statfs(parent)).type === 0x01021997) throw new Error('Invalid Linux CLI home.')
  const content = files.map(key => {
    const text = bundle.files[key]
    if (!text || typeof text !== 'string' || text.length > 256 * 1024) throw new Error('Incomplete bundled skills.')
    return text
  })
  return withSkillsLock(skillsDir, async () => {
    const release = await lockHome(skillsDir)
    try { return await install() } finally { release() }
  })

  async function install() {
    const root = join(baseDir, '.copilot-desktop-workflows')
    // Different Desktop builds can run concurrently. Their helpers and --guide content stay together.
    const tools = join(root, hash(JSON.stringify(content)))
    for (const folder of new Set([baseDir, dirname(skillsDir), skillsDir])) await directory(folder)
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
