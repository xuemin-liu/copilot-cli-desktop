import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import { captureLocalReview, workingFile } from './local-review-snapshot.mjs'

const digest = /^[a-f0-9]{64}$/

// Check the *whole* resulting file against bytes planned before editing, including unchanged hunks.
// A successful fix can make the last diff for a file disappear, so read targets even then.
async function checkEdit(root, before, after, expected) {
  for (const key of ['head', 'index', 'inventory']) {
    if (before[key] !== after[key]) throw new Error('Unexpected change to ' + key)
  }
  if (!Array.isArray(expected) || !expected.length) throw new Error('Expected target hashes are required.')
  const prior = new Map(before.files.map(file => [file.path, file]))
  const targets = new Set()
  for (const { path, sha256 } of expected) {
    const original = prior.get(path)
    if (!original?.sha256 || !digest.test(sha256) || targets.has(path)) throw new Error('Invalid edit target: ' + path)
    const actual = await workingFile(root, path, false)
    const captured = after.files.find(file => file.path === path)
    if (captured && captured.sha256 !== actual.sha256) throw new Error('Edit changed during verification: ' + path)
    if (original.mode !== actual.mode || sha256 !== actual.sha256) throw new Error('Unexpected edits in ' + path)
    targets.add(path)
  }
  const unrelated = manifest => manifest.files.filter(file => !targets.has(file.path))
  if (JSON.stringify(unrelated(before)) !== JSON.stringify(unrelated(after))) throw new Error('Unexpected changes outside edit targets.')
}

function verdict({ snapshot, manifest }, { receipt, required, checks, findings, gaps, agreed, exhausted }) {
  const blockers = []
  if (receipt?.complete !== true || receipt.hostRead !== true || receipt.snapshot !== snapshot || receipt.head !== manifest.head
    || !Number.isSafeInteger(receipt.round) || receipt.round < 1 || !Array.isArray(receipt.reviewers)
    || !receipt.reviewers.length || receipt.reviewers.some(seat => seat.delivered !== true)) {
    blockers.push('Incomplete or stale reviewer delivery')
  }
  if (!Array.isArray(required) || !required.length || !Array.isArray(checks)) blockers.push('Missing validation plan')
  else for (const command of required) {
    const latest = checks.filter(check => check.command === command && check.snapshot === snapshot).at(-1)
    if (typeof command !== 'string' || !command.trim() || latest?.passed !== true) blockers.push('Missing or failed check: ' + command)
  }
  if (!manifest.files.length) blockers.push('No changes to certify')
  if (!Array.isArray(findings) || findings.length) blockers.push('Outstanding findings')
  if (!Array.isArray(gaps) || gaps.length) blockers.push('Incomplete coverage')
  if (exhausted === true) blockers.push('Round limit without consensus')
  else if (agreed !== true) blockers.push('Consensus pending')
  const pending = manifest.layers.filter(layer => layer.name === 'unstaged' || layer.name === 'selected').flatMap(layer => layer.paths)
  if (pending.length) blockers.push('staged review pending')
  return { snapshot, pending, blockers, signedOff: !blockers.length }
}

function cliGit(args, what, okCodes = [0]) {
  // Match Desktop's buildGitEnvironment: both Git processes must find the same config and global ignores.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:GIT_|XDG_CONFIG_HOME$)/i.test(name) || /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/i.test(name)))
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: dirname(process.cwd()), LC_ALL: 'C' })
  try {
    const result = execFileSync('git', ['--no-pager', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000, maxBuffer: 16 * 1024 * 1024 })
    if (okCodes.includes(0)) return result
  } catch (error) {
    if (!error.signal && !error.code && okCodes.includes(error.status)) return error.stdout
  }
  throw new Error('Git could not read ' + what)
}

async function main([action, ...selected]) {
  const root = await realpath(process.cwd())
  if (!['snapshot', 'check-edit', 'verdict'].includes(action)) throw new Error('Usage: local-review.mjs snapshot|check-edit|verdict [selected files...]')
  const input = action === 'snapshot' ? null : JSON.parse(readFileSync(0, 'utf8'))
  const { snapshot, manifest } = await captureLocalReview(root, cliGit, selected)
  if (action === 'check-edit') await checkEdit(root, input.before, manifest, input.expected)
  if (action === 'verdict') {
    const result = verdict({ snapshot, manifest }, input)
    console.log(JSON.stringify(result))
    if (!result.signedOff) process.exitCode = 1
  } else console.log(JSON.stringify({ snapshot, manifest }))
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
