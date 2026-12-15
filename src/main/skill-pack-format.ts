import { isPrWorkflowSkillName } from './bundled-skills.js'

export interface SkillPack {
  id: string
  version: string
  skills: { name: string; markdown: string }[]
}

export interface SkillPackPreview extends SkillPack {
  token: string
  source: string
}

export interface InstalledPack {
  id: string
  version: string
  token: string
  names: string[]
  problems: string[]
  canRemove: boolean
}

export interface SkillPackList {
  target: string
  packs: InstalledPack[]
  unreadable: string[]
}

export const MAX_PACK_BYTES = 256 * 1024

export function packName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value)) {
    throw new Error('Use up to 64 lowercase letters and digits separated by single hyphens. Device names are reserved.')
  }
  return value
}

export function packVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value)) throw new Error('Use a version such as 1.0.0.')
  return value
}

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('Expected exactly these skill pack fields: ' + keys.join(', '))
  }
  return value as Record<string, unknown>
}

function safeText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing ' + field)
  const text = value.replace(/\r\n/g, '\n')
  // Reject invisible controls, including bidi overrides, and CLI dynamic command syntax.
  if (/[\p{Cf}\p{Cs}\u2028\u2029]/u.test(text) || /\p{Cc}/u.test(text.replace(/[\n\t]/g, ''))
    || /!\s*\x60|\x60{3,}\s*!/.test(text)) throw new Error('Unsafe control or shell syntax in ' + field)
  return text
}

export function parseSkillPack(data: unknown): SkillPack {
  const pack = fields(data, ['schemaVersion', 'id', 'version', 'skills'])
  if (pack.schemaVersion !== 1) throw new Error('Expected Desktop skill pack schemaVersion 1.')
  if (!Array.isArray(pack.skills) || !pack.skills.length || pack.skills.length > 20) throw new Error('Include 1 to 20 skills.')
  const seen = new Set<string>()
  const skills = pack.skills.map(item => {
    const skill = fields(item, ['name', 'description', 'instructions'])
    const name = packName(skill.name)
    if (name === 'crew' || isPrWorkflowSkillName(name) || seen.has(name)) throw new Error('Reserved or duplicate skill: ' + name)
    seen.add(name)
    const description = safeText(skill.description, 'description')
    const body = safeText(skill.instructions, 'instructions')
    if (description.length > 1024 || /[\n\t]/.test(description)) throw new Error('Use a one-line description up to 1024 characters.')
    if (Buffer.byteLength(body) > 65536) throw new Error('Instructions must fit in 64 KiB per skill.')
    // Construct the only supported frontmatter. Never splice author-supplied YAML into a skill.
    const markdown = '---\nname: ' + JSON.stringify(name) + '\ndescription: ' + JSON.stringify(description)
      + '\nuser-invocable: true\n---\n\n' + body + (body.endsWith('\n') ? '' : '\n')
    return { name, markdown }
  })
  return { id: packName(pack.id), version: packVersion(pack.version), skills }
}
