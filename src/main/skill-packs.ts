import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isPrWorkflowSkillName } from './bundled-skills.js'
import { cliSkillsLocations, withSkillsLock } from './pr-workflow-skills.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import type { SessionCli } from './session-cli.js'
import {
  MAX_PACK_BYTES, packName, packVersion, parseSkillPack,
  type InstalledPack, type SkillPack, type SkillPackList,
} from './skill-pack-format.js'

interface Receipt {
  id: string
  version: string
  token: string
  skills: { name: string; sha256: string }[]
}

const marker = '.desktop-skill-pack'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function absent(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

function readText(path: string, limit: number, guard?: PackGuard) {
  return readRegularFile(path, async (file, size) => {
    if (guard) await guard.file(path, await file.stat())
    if (size > limit) throw new Error('File exceeds ' + limit + ' bytes.')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readSlice(file, 0, size))
  })
}

export async function readSkillPack(path: string): Promise<SkillPack> {
  return (await readPackSource(path)).pack
}

export async function readPackSource(path: string) {
  const source = await readText(path, MAX_PACK_BYTES)
  return { source, pack: parsePackSource(source) }
}

export function parsePackSource(text: string): SkillPack {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_PACK_BYTES) throw new Error('Invalid pack size.')
  let data: unknown
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch { throw new Error('Choose a valid Desktop skill pack JSON file.') }
  return parseSkillPack(data)
}

// Receipts are local files too. Validate every component before building any paths from them.
// Accept newly reserved skill names here so users can still see and forget an old pack.
async function readReceipt(path: string, id: string, guard?: PackGuard): Promise<Receipt> {
  const data = JSON.parse(await readText(path, 8192, guard)) as Receipt
  if (data?.id !== id || typeof data.token !== 'string' || !/^[a-f0-9-]{36}$/.test(data.token)
    || !Array.isArray(data.skills) || !data.skills.length || data.skills.length > 20) throw new Error('Invalid skill pack receipt: ' + id)
  const skills = data.skills.map(({ name, sha256 }) => {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid skill hash.')
    return { name: packName(name), sha256 }
  })
  if (new Set(skills.map(skill => skill.name)).size !== skills.length) throw new Error('Duplicate skill in receipt.')
  return { id: packName(id), version: packVersion(data.version), token: data.token, skills }
}

async function directory(path: string, create = false, guard?: PackGuard): Promise<boolean> {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const info = await lstat(path).catch(absent)
  if (!info && !create) return false
  if (!info?.isDirectory()) throw new Error('Skill packs require a regular directory without links: ' + path)
  await guard?.directory(path)
  return true
}

type Status = 'installed' | 'missing' | 'changed' | 'reserved'

/** Only a matching receipt, private installation marker and unchanged, otherwise empty folder confer ownership. */
async function status(dir: string, token: string, skill: Receipt['skills'][number], guard?: PackGuard): Promise<Status> {
  if (skill.name === 'crew' || isPrWorkflowSkillName(skill.name)) return 'reserved'
  if (!await directory(dir, false, guard)) return 'missing'
  const entries = await readdir(dir)
  if (entries.length !== 2 || !entries.includes(marker) || !entries.includes('SKILL.md')) return 'changed'
  if (await readText(join(dir, marker), 64, guard) !== token) return 'changed'
  return hash(await readText(join(dir, 'SKILL.md'), MAX_PACK_BYTES, guard)) === skill.sha256 ? 'installed' : 'changed'
}

interface PackGuard {
  lock<T>(work: () => Promise<T>): Promise<T>
  directory(path: string): Promise<void>
  file(path: string, info: import('node:fs').Stats): Promise<void>
  names(): Promise<Set<string>>
}

export function skillPacks(cli: SessionCli, env: NodeJS.ProcessEnv = process.env, home = homedir(), guard?: PackGuard) {
  const { skillsDir, baseDir, backupsDir } = cliSkillsLocations(cli, env, home)
  const lock = <T>(work: () => Promise<T>) => guard ? guard.lock(work) : withSkillsLock(skillsDir, work)
  const registry = join(baseDir, '.copilot-desktop-skill-packs')
  const receiptPath = (id: string) => join(registry, packName(id) + '.json')
  const folders = [...new Set([baseDir, dirname(skillsDir), skillsDir, registry])]

  async function inspect(receipt: Receipt): Promise<InstalledPack> {
    const problems: string[] = []
    let canRemove = true
    for (const skill of receipt.skills) {
      const state = await status(join(skillsDir, skill.name), receipt.token, skill, guard).catch(() => 'changed')
      if (state === 'installed') continue
      if (state !== 'missing') canRemove = false
      const reason = state === 'reserved' ? 'now reserved by Desktop. Check backups in ' + backupsDir
        : state === 'missing' ? 'missing' : 'changed, unreadable or no longer owned by this pack'
      problems.push(skill.name + ' — ' + reason)
    }
    return { id: receipt.id, version: receipt.version, token: receipt.token, names: receipt.skills.map(s => s.name), problems, canRemove }
  }

  function list(): Promise<SkillPackList> {
    return lock(async () => {
      const packs: InstalledPack[] = []
      const unreadable: string[] = []
      for (const folder of folders) await directory(folder, false, guard)
      for (const file of (await readdir(registry).catch(absent) ?? []).sort()) {
        if (!file.endsWith('.json')) continue
        try {
          const id = packName(file.slice(0, -5))
          packs.push(await inspect(await readReceipt(receiptPath(id), id, guard)))
        } catch {
          // A damaged or sync-conflict copy must not hide other packs. Never act on an unreadable receipt.
          unreadable.push(file.replace(/[\p{Cc}\p{Cf}]/gu, '�'))
        }
      }
      return { target: skillsDir, packs, unreadable }
    })
  }

  async function removeFiles(receipt: Receipt): Promise<void> {
    for (const skill of receipt.skills) {
      const dir = join(skillsDir, skill.name)
      const state = await status(dir, receipt.token, skill, guard)
      if (state === 'missing') continue
      if (state !== 'installed') throw new Error('Skill changed: ' + skill.name)
      await unlink(join(dir, 'SKILL.md'))
      await unlink(join(dir, marker))
      await rmdir(dir)
    }
  }

  // A complete file becomes visible at once. Unlike rename, link cannot replace a racing destination.
  async function publish(path: string, contents: string): Promise<void> {
    const stage = join(registry, randomUUID() + '.tmp')
    const file = await open(stage, 'wx', 0o600)
    try {
      try {
        await file.writeFile(contents)
        await file.sync()
      } finally {
        await file.close()
      }
      await link(stage, path)
    } finally {
      // Once linked, a leftover staging name must not turn success into an untracked partial install.
      await unlink(stage).catch(() => {})
    }
  }

  async function installSkill(dir: string, token: string, markdown: string): Promise<void> {
    await mkdir(dir, { mode: 0o700 })
    await guard?.directory(dir)
    try {
      await publish(join(dir, marker), token)
      try {
        await publish(join(dir, 'SKILL.md'), markdown)
      } catch (error) {
        if (!guard || await readText(join(dir, marker), 64, guard) === token) await unlink(join(dir, marker))
        throw error
      }
    } catch (error) {
      await rmdir(dir)
      throw error
    }
  }

  function install(pack: SkillPack, check = () => {}): Promise<void> {
    return lock(async () => {
      check()
      for (const folder of folders) await directory(folder, true, guard)
      const path = receiptPath(pack.id)
      if (await lstat(path).catch(absent)) throw new Error('Pack already installed. Remove it before installing another version.')
      const taken = guard ? await guard.names() : await localNames()
      for (const skill of pack.skills) {
        if (taken.has(skill.name)) throw new Error('A skill or folder already exists: ' + skill.name)
      }
      const receipt: Receipt = {
        id: pack.id, version: pack.version, token: randomUUID(),
        skills: pack.skills.map(s => ({ name: s.name, sha256: hash(s.markdown) })),
      }
      // Journal first. After interruption the list reports missing or incomplete skills instead of silently losing them.
      check()
      await publish(path, JSON.stringify(receipt))
      const installed: Receipt['skills'] = []
      try {
        for (const [index, skill] of pack.skills.entries()) {
          await installSkill(join(skillsDir, skill.name), receipt.token, skill.markdown)
          installed.push(receipt.skills[index]!)
        }
      } catch (error) {
        await removeFiles({ ...receipt, skills: installed })
        if (!guard || (await readReceipt(path, pack.id, guard)).token === receipt.token) await unlink(path)
        throw error
      }
    })
  }

  async function localNames() {
    const existing = await readdir(skillsDir)
    if (cli === 'copilot' || cli === 'codex') existing.push(...await readdir(join(home, '.agents', 'skills')).catch(absent) ?? [])
    return new Set(existing.map(name => name.toLowerCase()))
  }

  function remove(id: string, token: string, forget: boolean, check = () => {}): Promise<void> {
    return lock(async () => {
      for (const folder of folders) await directory(folder, false, guard)
      const path = receiptPath(id)
      const receipt = await readReceipt(path, id, guard)
      if (receipt.token !== token) throw new Error('Pack changed. Reopen the skill packs list.')
      if (forget) check()
      else {
        const pack = await inspect(receipt)
        if (!pack.canRemove) throw new Error(pack.problems.join('\n'))
        check()
        await removeFiles(receipt)
      }
      if (guard && (await readReceipt(path, id, guard)).token !== token) throw new Error('Pack changed.')
      await unlink(path)
    })
  }

  return { target: skillsDir, list, install, remove }
}
