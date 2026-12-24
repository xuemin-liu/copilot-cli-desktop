import { randomBytes } from 'node:crypto'
import { basename, isAbsolute, join } from 'node:path'
import { plainFs } from './plain-fs.js'
import type { PrVerificationMode } from './pr-verification.js'

export interface VerificationTest {
  revision: 'head' | 'base'
  result: 'passed' | 'failed' | 'blocked'
  name: string
}

export interface VerificationReport {
  sequence: number
  identified: number
  verifying: number
  confirmed: number
  disproved: number
  inconclusive: number
  tests: VerificationTest[]
  tokens?: number
}

export interface VerificationAttempt {
  id: string
  endedAt?: number
  report?: VerificationReport
  warning?: string
}

function object(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}

function count(value: unknown, max = 1_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
}

/** These are display-only snapshots. Never interpret a count, even zero, as a verdict. */
export function readVerificationReport(value: unknown): VerificationReport | null {
  if (!object(value, ['sequence', 'identified', 'verifying', 'confirmed', 'disproved', 'inconclusive', 'tests', 'tokens'])) return null
  const { sequence, identified, verifying, confirmed, disproved, inconclusive, tokens } = value
  if (!count(sequence) || !sequence || !count(identified) || !count(verifying) || !count(confirmed)
    || !count(disproved) || !count(inconclusive) || verifying + confirmed + disproved + inconclusive > identified
    || (tokens !== undefined && !count(tokens, 1_000_000_000_000))
    || !Array.isArray(value.tests) || value.tests.length > 32) return null
  const tests: VerificationTest[] = []
  for (const test of value.tests) {
    if (!object(test, ['revision', 'result', 'name'])) return null
    const { revision, result, name } = test
    if ((revision !== 'head' && revision !== 'base') || (result !== 'passed' && result !== 'failed' && result !== 'blocked')
      || typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._ -]{0,63}$/u.test(name)) return null
    tests.push({ revision, result, name })
  }
  return { sequence, identified, verifying, confirmed, disproved, inconclusive, tests, ...(tokens === undefined ? {} : { tokens }) }
}

// Only the direct v-<attempt> siblings of this seat's checkout are disposable. Neither a receipt
// nor a report supplies a filesystem path. Do not follow a replaced reviewer root or a junction.
const ownedRoot = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const scratchName = /^v-[a-f0-9]{16}$/

export async function clearVerificationCopies(root: string): Promise<boolean> {
  try {
    if (!isAbsolute(root) || !ownedRoot.test(basename(root))) return false
    const dir = await plainFs.promises.lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (!dir) return true
    if (!dir.isDirectory()) return false
    for (const name of await plainFs.promises.readdir(root)) {
      if (scratchName.test(name)) await plainFs.promises.rm(join(root, name), { recursive: true, force: true, maxRetries: 3 })
    }
    return true
  } catch {
    return false
  }
}

/** Called under the seat's launch/refresh ownership, including when an idle tab keeps its generation. */
export async function startVerificationAttempt(root: string, mode: PrVerificationMode): Promise<VerificationAttempt> {
  const id = randomBytes(8).toString('hex')
  if (!await clearVerificationCopies(root)) return { id, warning: 'Could not clear previous verification copies. Temporary tests are unavailable.' }
  if (mode !== 'quick') {
    try {
      await plainFs.promises.mkdir(join(root, 'v-' + id), { mode: 0o700 })
    } catch {
      return { id, warning: 'Could not prepare the verification folder. Temporary tests are unavailable.' }
    }
  }
  return { id }
}
