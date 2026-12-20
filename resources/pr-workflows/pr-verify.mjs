#!/usr/bin/env node
// Reviewer-side only. Desktop never accepts a command, path or revision to execute.
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname, isAbsolute, join } from 'node:path'

function prepare(cfg, configPath, target) {
  if (!['verified', 'deep'].includes(cfg.verificationMode) || !['head', 'base'].includes(target)) {
    throw new Error('Temporary verification requires Verified or Deep Review and a head or base target.')
  }
  const sha = cfg[target]
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error('Invalid pinned revision.')
  const helper = dirname(configPath)
  const root = dirname(helper)
  const source = join(root, 'checkout')
  const scratch = join(root, 'v-' + cfg.attempt)
  // Desktop has to have created this attempt's directory. Never recreate one after rotation.
  if (basename(helper) !== 'helper' || basename(configPath) !== 'seat-receipt.json' ||
      ![root, helper, source, scratch].every(path => lstatSync(path).isDirectory()) ||
      !lstatSync(configPath).isFile() || !lstatSync(join(source, '.git')).isFile()) {
    throw new Error('Verification area is unavailable.')
  }
  const directory = mkdtempSync(join(scratch, target + '-'))
  // As in copyMeetingHistory, transfer the named commit into an independent repo. No local
  // clone hardlinks, alternates, remotes, templates, hooks, submodules or inherited Git settings.
  const env = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, '.git', 'no-global-config'), GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  }
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  // The disposable checkout is deeper on disk, and Git for Windows cannot inherit core.longpaths here.
  const git = (...args) => execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=' + join(directory, '.git', 'no-hooks'), ...args], {
    cwd: directory, env, windowsHide: true, encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  git('init', '--quiet', '--template=', '--object-format=' + (sha.length === 64 ? 'sha256' : 'sha1'))
  git('-c', 'protocol.version=2', 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-write-fetch-head',
    '--no-recurse-submodules', '--', realpathSync(source), sha)
  git('checkout', '--quiet', '--detach', sha)
  if (git('rev-parse', 'HEAD') !== sha || git('remote')) throw new Error('Could not confirm the isolated revision.')
  console.log(JSON.stringify({ target, sha, directory }))
}

function number(value) {
  if (!/^(?:0|[1-9]\d{0,12})$/.test(value)) throw new Error('Supply whole nonnegative counts.')
  return Number(value)
}

function progress(args) {
  if (args.length < 6) throw new Error('Supply sequence, identified, verifying, confirmed, disproved and inconclusive counts.')
  const [sequence, identified, verifying, confirmed, disproved, inconclusive] = args.slice(0, 6).map(number)
  const report = { sequence, identified, verifying, confirmed, disproved, inconclusive, tests: [] }
  for (let i = 6; i < args.length; i += 2) {
    if (args[i] === '--tokens' && report.tokens === undefined) report.tokens = number(args[i + 1])
    else if (args[i] === '--test' && args[i + 1]) {
      const [revision, result, name, extra] = args[i + 1].split(':')
      if (!name || extra !== undefined) throw new Error('Use --test head:passed:short-label or a base result.')
      report.tests.push({ revision, result, name })
    } else throw new Error('Expected --test or --tokens.')
  }
  return report
}

async function reportProgress(cfg, report) {
  const { port, seatToken, groupId, seatId, cli, generation, round, head, base, attempt } = cfg
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(seatToken)) {
    throw new Error('Invalid seat configuration.')
  }
  const body = JSON.stringify({ seatToken, groupId, seatId, cli, generation, round, head, base, attempt, report })
  if (Buffer.byteLength(body) > 8192) throw new Error('Progress report is too large.')
  await new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path: '/pr-seat-progress', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(5000),
    }, res => {
      res.resume()
      res.on('error', reject)
      res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('Desktop rejected this progress update. Check the round, sequence and totals.')))
    })
    req.on('error', reject)
    req.end(body)
  })
  console.log('Progress recorded.')
}

async function main() {
  const [attempt, action, ...args] = process.argv.slice(2)
  const file = process.env.COPILOT_DESKTOP_SEAT_RECEIPT
  if (!file || !isAbsolute(file)) throw new Error('This command needs a Desktop reviewer session.')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  // The explicit attempt came from the brief. The config path may already belong to the next turn.
  if (!/^[0-9a-f]{16}$/.test(attempt) || attempt !== cfg.attempt) throw new Error('Stale verification attempt.')
  if (action === 'prepare' && args.length === 1) prepare(cfg, file, args[0])
  else if (action === 'report') await reportProgress(cfg, progress(args))
  else throw new Error('Use pr-verify.mjs <attempt> prepare <head|base> or report <sequence> <counts> [--test …] [--tokens N].')
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
