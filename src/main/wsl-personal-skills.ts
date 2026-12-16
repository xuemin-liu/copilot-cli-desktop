import { basename, dirname, join, resolve } from 'node:path'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { FAILSAFE_SCHEMA, load } from 'js-yaml'
import { isPrWorkflowSkillName } from './bundled-skills.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import { samePath } from './host-path.js'
import { packName } from './skill-pack-format.js'

export interface PersonalSkill {
  name: string
  entries: { path: string; data: string | null }[]
}
export type CopyResult = 'copied' | 'exists' | 'failed'

const MAX_SKILLS = 12
const MAX_ENTRIES = 64
const MAX_FILE = 1024 * 1024
const MAX_TOTAL = 4 * MAX_FILE
const GUIDE = 'SKILL.md'

function personalName(value: string): string {
  const name = packName(value)
  if (name === 'crew' || isPrWorkflowSkillName(name)) throw new Error('Bundled and reserved skills cannot be copied.')
  return name
}

// A folder with a different declared name can shadow another skill at discovery.
export function declaredName(bytes: Buffer): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const front = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1]
    if (!front) return
    const fields = load(front, { schema: FAILSAFE_SCHEMA }) as { name?: unknown } | null
    return typeof fields?.name === 'string' ? fields.name : undefined
  } catch { return }
}

function checkPath(path: string): void {
  const parts = path.split('/')
  if (parts.length > 6 || path.length > 200 || parts.some(part => !part || part.startsWith('.') || /[. ]$/.test(part)
    || /[<>:"|?*\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part)
    || (part.toLowerCase() === 'skill.md' && path !== GUIDE))) {
    throw new Error('Choose a standalone skill without hidden or managed files, nested skills, or unsafe paths.')
  }
}

function checkSize(path: string, size: number, total: number): void {
  if (size > (path === GUIDE ? 256 * 1024 : MAX_FILE) || total + size > MAX_TOTAL) {
    throw new Error('Limit each guide to 256 KiB, each resource to 1 MiB and the selection to 4 MiB.')
  }
}

/** Validate both ends of the private worker protocol. Directories precede their children. */
export function validateSkills(skills: PersonalSkill[]): { bytes: number; files: number; listing: string } {
  if (!Array.isArray(skills) || !skills.length || skills.length > MAX_SKILLS) throw new Error('Choose 1 to 12 personal skills.')
  const names = new Set<string>()
  const paths: string[] = []
  let bytes = 0
  let files = 0
  for (const { name, entries } of skills) {
    if (names.has(personalName(name)) || !Array.isArray(entries)) throw new Error('Invalid or duplicate skill.')
    names.add(name)
    let guide = false
    const seen = new Set<string>()
    const folders = new Set([''])
    for (const { path, data } of entries) {
      checkPath(path)
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      if (!folders.has(parent) || seen.has(path.toLowerCase()) || paths.length >= MAX_ENTRIES) throw new Error('Invalid or duplicate path, or more than 64 entries.')
      seen.add(path.toLowerCase())
      paths.push(name + '/' + path)
      if (data === null) { folders.add(path); continue }
      if (typeof data !== 'string') throw new Error('Invalid skill file.')
      const buffer = Buffer.from(data, 'base64')
      if (buffer.toString('base64') !== data) throw new Error('Invalid skill encoding.')
      checkSize(path, buffer.length, bytes)
      if (path === GUIDE) {
        if (declaredName(buffer) !== name) throw new Error('SKILL.md must declare the same name as its folder in UTF-8 YAML frontmatter.')
        guide = true
      }
      files++
      bytes += buffer.length
    }
    if (!guide) throw new Error('Choose a folder containing SKILL.md.')
  }
  const listing = paths.join('\n')
  if (listing.length > 3000) throw new Error('Choose fewer skills so the full file list can be displayed.')
  return { bytes, files, listing }
}

async function canonical(path: string): Promise<string> {
  const actual = await realpath(path)
  if (actual !== path && (process.platform !== 'win32' || !samePath(actual, path) || (await lstat(path)).isSymbolicLink())) {
    throw new Error('Choose original folders and files without links or aliases.')
  }
  return actual
}

/** Host only. Paths come from the native picker. The renderer never supplies paths or receives file contents. */
export async function snapshotSkills(skillsDir: string, selected: string[]) {
  if (!selected.length || selected.length > MAX_SKILLS) throw new Error('Choose 1 to 12 personal skills.')
  if (process.platform === 'win32' && !/^[a-z]:\\/i.test(skillsDir)) throw new Error('Choose a local Windows skills folder.')
  await canonical(dirname(skillsDir))
  const root = await canonical(skillsDir)
  const skills: PersonalSkill[] = []
  let count = 0
  let bytes = 0
  for (const selection of selected) {
    // Match the picker's spelling, then compare exact resolved parents even on case-sensitive NTFS directories.
    if (resolve(selection) !== selection || !samePath(dirname(selection), root)) throw new Error('Select skill folders directly inside ' + skillsDir)
    const path = await canonical(selection)
    if (dirname(path) !== root) throw new Error('Select skill folders directly inside ' + skillsDir)
    const name = personalName(basename(path))
    const entries: PersonalSkill['entries'] = []
    async function visit(dir: string, prefix: string): Promise<void> {
      await canonical(dir)
      if (!(await lstat(dir)).isDirectory()) throw new Error('Choose a regular skill folder.')
      for await (const child of await opendir(dir)) {
        if (++count > MAX_ENTRIES) throw new Error('Choose at most 64 files and directories.')
        const key = prefix + child.name
        checkPath(key)
        const file = join(dir, child.name)
        if (child.isDirectory()) {
          entries.push({ path: key, data: null })
          await visit(file, key + '/')
        } else {
          await canonical(file)
          const data = await readRegularFile(file, async (handle, size) => {
            const info = await handle.stat()
            if (info.nlink !== 1) throw new Error('Linked files cannot be shared.')
            checkSize(key, size, bytes)
            const buffer = await readSlice(handle, 0, size)
            await canonical(file)
            const after = await lstat(file)
            if (after.ino !== info.ino || after.dev !== info.dev || after.nlink !== 1 || after.size !== size || after.mtimeMs !== info.mtimeMs) {
              throw new Error('Skill changed during selection. Try again.')
            }
            bytes += size
            return buffer.toString('base64')
          })
          entries.push({ path: key, data })
        }
      }
      await canonical(dir)
    }
    await visit(path, '')
    skills.push({ name, entries })
  }
  return { skills, ...validateSkills(skills) }
}
