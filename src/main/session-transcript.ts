import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { claudeConfigRoot } from './agent-cli.js'
import { copilotSessionRoot } from './session-fork.js'

export async function transcriptPath(cli: 'copilot' | 'claude', sessionId: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (cli === 'copilot') return join(copilotSessionRoot(env), sessionId, 'events.jsonl')
  const projects = join(claudeConfigRoot(env), 'projects')
  let found: string | undefined
  for (const folder of await readdir(projects, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue
    const file = join(projects, folder.name, `${sessionId}.jsonl`)
    if (!(await lstat(file).catch(() => null))?.isFile()) continue
    if (found) return undefined
    found = file
  }
  return found
}

/** The search index joins its plain-text steps with newlines and stores their UTF-8 byte positions in a JSON BLOB. */
export function antigravitySteps(body: unknown, rawOffsets: unknown, format: (text: string) => string): Array<{ step: number; text: string }> {
  if (typeof body !== 'string' || !(rawOffsets instanceof Uint8Array)) return []
  try {
    const bytes = Buffer.from(body)
    const offsets: unknown = JSON.parse(Buffer.from(rawOffsets).toString('utf8'))
    if (!Array.isArray(offsets)) return []
    const steps: Array<{ step: number; text: string }> = []
    let previousStep = -1
    let previousOffset = -1
    for (let index = 0; index < offsets.length; index++) {
      const offset: unknown = offsets[index]
      if (!Array.isArray(offset) || offset.length !== 2) return []
      const [step, start] = offset
      const end = index + 1 === offsets.length ? bytes.length : offsets[index + 1]?.[1]
      if (!Number.isSafeInteger(step) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
        || step <= previousStep || start <= previousOffset || start < 0 || end < start || end > bytes.length) return []
      const text = format(bytes.toString('utf8', start, end))
      if (text) steps.push({ step, text })
      previousStep = step
      previousOffset = start
    }
    return steps
  } catch {
    return []
  }
}
