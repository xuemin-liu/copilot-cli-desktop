// Local, opt-in measurement only. No delivery or approval code reads these files.
import { createHash } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = new Set(['queued', 'worker', 'plan-wait', 'plan-start', 'plan-settled', 'plan-release',
  'pr-wait', 'revision', 'pr-start', 'pr-retry', 'pr-settled', 'pr-obsolete', 'pr-release', 'review-timeout'])
const author = new Set(['implement-start', 'implement-end', 'check-start', 'check-end', 'ci-start', 'ci-end', 'merged', 'cleanup'])
const reasons = new Set(['initial', 'head', 'base', 'both', 'repeat', 'blocker', 'retry', 'passed', 'failed', 'timeout', 'cancelled'])
const positive = value => Number.isSafeInteger(value) && value > 0
const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const key = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const maxBytes = 2 * 1024 * 1024

// Separate from author check/CI attempts and Desktop's reviewer-slot waits. A random
// operation ID pairs just one invocation, even if several commands run concurrently.
const localOutcomes = ['passed', 'failed', 'launch-error', 'queue-timeout', 'timeout', 'cancelled', 'teardown-incomplete']
function validLocal(row) {
  if (!key(row.operation) || !['build', 'electron', 'wsl'].includes(row.kind)) return false
  const fields = ['source', 'run', 'at', 'event', 'kind', 'operation']
  if (row.event === 'local-queued' && typeof row.retry === 'boolean') fields.push('retry')
  else if (row.event === 'local-start' && ['limited', 'disabled', 'bypass'].includes(row.mode)) fields.push('mode')
  else if (row.event === 'local-end' && localOutcomes.includes(row.reason)) fields.push('reason')
  else return false
  return Object.keys(row).every(field => fields.includes(field))
}

// The private worktree name is generated once at launch. Switching branches
// does not change the key. A duplicate worker key invalidates the sample.
export function deliveryKey(name) {
  return createHash('sha256').update('delivery-1/' + name).digest('hex').slice(0, 32)
}

export function validTiming(row) {
  const { source, run, at, event } = row ?? {}
  if (!key(run) || !positive(at)) return false
  if (source === 'local') return validLocal(row)
  if (!(source === 'desktop' ? desktop : source === 'author' ? author : null)?.has(event)) return false
  for (const [field, value] of Object.entries(row)) {
    if (['source', 'run', 'at', 'event'].includes(field)) continue
    if (['pr', 'round', 'attempt'].includes(field) && positive(value)) continue
    if (['head', 'base', 'requestedHead', 'requestedBase', 'reportedBase'].includes(field) && sha(value)) continue
    if (field === 'reason' && reasons.has(value)) continue
    return false
  }
  if (event.startsWith('pr-') || event === 'revision' || event === 'merged') {
    if (!positive(row.pr)) return false
  }
  if (event === 'revision' && (!sha(row.requestedHead) || !sha(row.requestedBase))) return false
  if (['revision', 'pr-start'].includes(event) && (!sha(row.head) || !sha(row.base))) return false
  if (event === 'merged' && !sha(row.head)) return false
  if (event.startsWith('ci-') || event.startsWith('check-')) {
    if (!positive(row.attempt)) return false
    if (event.endsWith('-end') && !['passed', 'failed', 'timeout', 'cancelled'].includes(row.reason)) return false
  }
  return true
}

// Independent caps and locations for host and self-reported events. No rotation
// or automated deletion. A full/unavailable store just leaves a measurement gap.
export async function appendTiming(root, row) {
  if (process.env.COPILOT_DESKTOP_DELIVERY_TIMING !== '1' || !root || !isAbsolute(root) || !validTiming(row)) return false
  const line = JSON.stringify(row) + '\n'
  if (Buffer.byteLength(line) > 1024) return false
  const path = join(root, 'delivery-' + row.source + '.jsonl')
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) return false
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size >= maxBytes)) return false
  const file = await open(path, 'a', 0o600)
  try {
    const stat = await file.stat()
    if (stat.size + Buffer.byteLength(line) > maxBytes || !stat.isFile() || stat.nlink !== 1) return false
    await file.appendFile(line)
    return true
  } finally { await file.close() }
}

export function mergeTime(pull, repository, pr, head, target) {
  if (pull?.merged === true && typeof pull.merged_at === 'string' && pull.number === pr
    && pull.head?.sha === head && sha(head) && typeof target === 'string' && target && pull.base?.ref === target
    && typeof repository === 'string' && repository && pull.head?.repo?.full_name === repository
    && pull.base.repo?.full_name === repository) return Date.parse(pull.merged_at)
}

async function main([run, event, ...args]) {
  if (process.env.COPILOT_DESKTOP_DELIVERY_TIMING !== '1') return
  if (run === 'key') return console.log(deliveryKey(basename(process.cwd())))
  if (!key(run) || !author.has(event)) throw new Error()
  const row = { run, source: 'author', event, at: Date.now() }
  if (event === 'merged') {
    const [repository, number, head, target] = args
    let json = ''
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      json += chunk
      if (json.length > 16384) throw new Error()
    }
    row.pr = Number(number)
    row.head = head
    row.at = mergeTime(JSON.parse(json.replace(/^\uFEFF/, '')), repository, row.pr, head, target)
  } else if (event.startsWith('ci-') || event.startsWith('check-')) {
    row.attempt = Number(args.shift())
    if (event.endsWith('-end')) row.reason = args.shift()
    if (args.length) row.at = Date.parse(args.shift())
    if (args.length) throw new Error()
  } else if (args.length) throw new Error()
  if (!await appendTiming(process.env.COPILOT_DESKTOP_PR_STATE, row)) throw new Error()
}

if (process.argv[1] && basename(process.argv[1]) === 'delivery-timing.mjs' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Timing event was not recorded. Check the run key, fields and local storage.')
    process.exitCode = 1
  })
}
