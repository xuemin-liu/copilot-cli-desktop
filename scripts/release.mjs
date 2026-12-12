#!/usr/bin/env node
// Cuts and publishes releases so that several people or agents asking at about the same time cannot step on each other.
//
//   pnpm release tag [--dry-run] [--version x.y.z] [--allow-same-base]
//       Tags the next version from current origin/main. Works in a throwaway worktree (never the checkout you are in),
//       changes only package.json's version, and pushes only the new tag, never with force.
//   pnpm release publish vX.Y.Z [--notes-file file]
//       Waits for that tag's release builds, checks the draft holds one complete, consistent build per platform, and
//       publishes it, making it Latest only when it is the highest release. Safe to run again: it resumes or does nothing.
//
// A lock in the repository's git directory makes runs from this clone and its worktrees take turns (best effort: a lost
// lock is detected and the run stops before writing). Other clones are kept in order by GitHub itself: a tag name can be
// created once, and the release workflow refuses a tag that is out of order (scripts/release-guard.mjs).

import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import {
  ORDER_RECOVERY,
  checkReleaseCommitShape,
  checkReleaseOrder,
  draftOnlyTags,
  existingReleaseBase,
  highestVersionTag,
  isActiveRun,
  isVersionTag,
  latestFlag,
  nextVersionTag,
  parseLsRemoteTags,
  pickRun,
  releaseForTag,
  setPackageVersion,
  shouldBeLatest,
  verifyReleaseAssets,
} from './release-lib.mjs'
import { gh, ghJson, listReleases } from './release-guard.mjs'

const require = createRequire(import.meta.url)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const MINUTE = 60_000

function git(args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        error.message = `git ${args.join(' ')} failed: ${(stderr || error.message).trim()}`
        reject(error)
      } else resolve(stdout.trim())
    })
  })
}

async function gitOk(args, options) {
  try {
    await git(args, options)
    return true
  } catch {
    return false
  }
}

const say = (message) => console.log(`release: ${message}`)

class Lock {
  static async take(commonDir) {
    const lockfile = require('proper-lockfile')
    const lock = new Lock()
    const lockfilePath = path.join(commonDir, 'release.lock')
    try {
      lock.release = await lockfile.lock(commonDir, {
        lockfilePath,
        realpath: false,
        stale: 60_000,
        update: 10_000,
        retries: { retries: 30, minTimeout: 2000, maxTimeout: 10_000 },
        onCompromised: (error) => {
          lock.lost = error
        },
      })
    } catch (error) {
      throw new Error(`Another release is in progress in this repository (${lockfilePath}): ${error.message}`)
    }
    return lock
  }

  /** Called right before each write to GitHub: a lock that was lost may now be held by another run. */
  check() {
    if (this.lost) throw new Error(`The release lock was lost (${this.lost.message}); stopping before writing anything`)
  }

  async free() {
    if (!this.release) return
    const release = this.release
    this.release = null
    await release().catch(() => {})
  }
}

async function repoContext() {
  const root = await git(['rev-parse', '--show-toplevel'])
  const commonDir = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const repo = (await gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).trim()
  return { root, commonDir, repo }
}

async function ensureCommit(sha, root) {
  if (!(await gitOk(['cat-file', '-e', `${sha}^{commit}`], { cwd: root }))) {
    await git(['fetch', '--no-tags', '--quiet', 'origin', sha], { cwd: root })
  }
}

async function remoteTags(root) {
  return parseLsRemoteTags(await git(['ls-remote', '--tags', 'origin'], { cwd: root }))
}

async function releaseDiff(cwd, revisions = []) {
  const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames']
  const numstat = await git([...diff, '--numstat', ...revisions, '--'], { cwd })
  const files = numstat.split('\n').filter(Boolean).map((line) => {
    const [additions, deletions, filename] = line.split('\t')
    return { filename, additions: Number(additions), deletions: Number(deletions) }
  })
  if (files.length === 1 && files[0].filename === 'package.json') {
    files[0].patch = await git([...diff, ...revisions, '--', 'package.json'], { cwd })
  }
  return files
}

export async function localReleaseBase(tag, sha, root) {
  await ensureCommit(sha, root)
  // Read the actual parents even at a shallow boundary. Ignore parent-like lines in the message.
  const commit = await git(['cat-file', 'commit', sha], { cwd: root })
  const headers = commit.split('\n\n', 1)[0]
  const parents = [...headers.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1])
  if (parents.length !== 1) return sha
  await ensureCommit(parents[0], root)
  const files = await releaseDiff(root, [parents[0], sha])
  return existingReleaseBase(tag, { sha, parents, files })
}

// --- tag -------------------------------------------------------------------------------------------------------------

async function tagCommand(options) {
  const { root, commonDir, repo } = await repoContext()
  const lock = await Lock.take(commonDir)
  let worktree = null
  try {
    const mainLine = await git(['ls-remote', 'origin', 'refs/heads/main'], { cwd: root })
    const base = mainLine.split(/\s+/)[0]
    if (!/^[0-9a-f]{40}$/.test(base ?? '')) throw new Error('Could not read origin main')
    await git(['fetch', '--no-tags', '--quiet', 'origin', base], { cwd: root })

    const tags = await remoteTags(root)
    const releases = await listReleases(repo)
    const releaseTags = releases.map((release) => release.tag_name)
    // A release (a draft made by hand, say) can name a tag that does not exist yet: its number is taken too.
    const tag = nextVersionTag([...tags.keys(), ...releaseTags], options.version)
    say(`next version ${tag}, from main ${base.slice(0, 12)}`)

    const bases = new Map()
    const baseOfTag = async (name) => {
      const sha = tags.get(name)
      if (!sha) return null
      if (!bases.has(name)) bases.set(name, await localReleaseBase(name, sha, root))
      return bases.get(name)
    }
    const drafts = draftOnlyTags(releases)
    const problems = await checkReleaseOrder({
      tag,
      tagBase: base,
      mainSha: base,
      releaseTags,
      baseOf: baseOfTag,
      isDraft: (name) => drafts.has(name),
      isAncestorOrEqual: (a, b) => (a === b ? true : gitOk(['merge-base', '--is-ancestor', a, b], { cwd: root })),
    })
    if (problems.length > 0) throw new Error(`${problems.join('; ')}. ${ORDER_RECOVERY}`)

    if (!options.allowSameBase) {
      const highestRelease = highestVersionTag(releaseTags.filter((name) => tags.has(name)))
      const highestTag = highestVersionTag([...tags.keys()])
      for (const name of new Set([highestRelease, highestTag].filter(Boolean))) {
        if ((await baseOfTag(name)) === base) {
          throw new Error(
            `${name} is already ${releaseTags.includes(name) ? 'released' : 'being built'} from this main commit (${base.slice(0, 12)}). ` +
              'Merge something first, or pass --allow-same-base to release the same code again.',
          )
        }
      }
    }

    worktree = await mkdtemp(path.join(os.tmpdir(), 'release-'))
    await git(['worktree', 'add', '--detach', '--quiet', worktree, base], { cwd: root })
    const packagePath = path.join(worktree, 'package.json')
    const version = tag.slice(1)
    await writeFile(packagePath, setPackageVersion(await readFile(packagePath, 'utf8'), version))
    const files = await releaseDiff(worktree)
    const shape = checkReleaseCommitShape({ tag, parents: [base], files })
    if (shape.length > 0) throw new Error(`The release commit would be wrong: ${shape.join('; ')}`)

    if (options.dryRun) {
      say(`dry run: would commit "chore: release ${tag}" on ${base.slice(0, 12)} and push tag ${tag}; nothing was written`)
      return
    }

    await git(['add', '--', 'package.json'], { cwd: worktree })
    await git(['commit', '--quiet', '-m', `chore: release ${tag}`], { cwd: worktree })
    const commit = await git(['rev-parse', 'HEAD'], { cwd: worktree })
    lock.check()
    try {
      await git(['push', '--quiet', 'origin', `${commit}:refs/tags/${tag}`], { cwd: root })
    } catch (error) {
      const holder = (await remoteTags(root)).get(tag)
      throw new Error(
        holder
          ? `${tag} was taken by another release (${holder.slice(0, 12)}) a moment ago. Run "pnpm release tag" again for the next number.`
          : error.message,
      )
    }
    const pushed = (await remoteTags(root)).get(tag)
    if (pushed !== commit) throw new Error(`origin has ${tag} at ${pushed ?? 'nothing'}, not at ${commit}`)
    say(`pushed ${tag} at ${commit.slice(0, 12)}. The release workflow builds it into a draft.`)
    say(`next: pnpm release publish ${tag}`)
  } finally {
    if (worktree) {
      await git(['worktree', 'remove', '--force', worktree], { cwd: root }).catch(() => {})
      await rm(worktree, { recursive: true, force: true }).catch(() => {})
      await git(['worktree', 'prune'], { cwd: root }).catch(() => {})
    }
    await lock.free()
  }
}

// --- publish ---------------------------------------------------------------------------------------------------------

async function listRuns(workflow, tag) {
  return ghJson([
    'run',
    'list',
    '--workflow',
    workflow,
    '--branch',
    tag,
    '--limit',
    '50',
    '--json',
    'databaseId,event,headSha,createdAt,status,conclusion,attempt,url',
  ])
}

async function waitForRun(workflow, tag, { event, headSha, appearMs, finishMs }) {
  const appearBy = Date.now() + appearMs
  const finishBy = Date.now() + finishMs
  let announced = null
  for (;;) {
    const run = pickRun(await listRuns(workflow, tag), { event, headSha })
    if (!run && Date.now() > appearBy) {
      throw new Error(`No ${workflow} run (${event}) for ${tag} at ${headSha.slice(0, 12)} appeared. Run "pnpm release publish ${tag}" again to resume.`)
    }
    if (run && !isActiveRun(run)) {
      if (run.conclusion !== 'success') {
        throw new Error(
          `${workflow} for ${tag} ended ${run.conclusion} (${run.url}); nothing was published. If a re-run can succeed ` +
            `(a cancelled or flaky run), use "Re-run failed jobs" on it and then run "pnpm release publish ${tag}" again; ` +
            'otherwise fix the cause and release a new version.',
        )
      }
      return run
    }
    if (Date.now() > finishBy) {
      throw new Error(`${workflow} for ${tag} is still ${run?.status ?? 'missing'} (${run?.url ?? ''}). Run "pnpm release publish ${tag}" again to resume.`)
    }
    if (run && announced !== run.status) {
      say(`waiting for ${workflow}: ${run.status} (${run.url})`)
      announced = run.status
    }
    await sleep(MINUTE)
  }
}

async function downloadAsset(repo, id) {
  return gh(['api', `repos/${repo}/releases/assets/${id}`, '-H', 'Accept: application/octet-stream'])
}

async function checkAssets(repo, tag, release, build) {
  const texts = {}
  for (const asset of release.assets) {
    if (/^(latest.*\.yml|SHA256SUMS-.*\.txt)$/.test(asset.name)) texts[asset.name] = await downloadAsset(repo, asset.id)
  }
  return verifyReleaseAssets({ version: tag.slice(1), build, assets: release.assets, texts })
}

function publishedStable(releases) {
  return releases.filter((release) => !release.draft && !release.prerelease && isVersionTag(release.tag_name)).map((release) => release.tag_name)
}

/**
 * Makes releases/latest the highest published stable release, as another clone may have published meanwhile. Reads Latest
 * before listing the releases, and checks again after every change, so a stale list cannot leave Latest pointing back:
 * whichever run changes Latest last also verifies it last.
 */
async function ensureLatest(repo, lock) {
  const MAX_EDITS = 5
  for (let edits = 0; ; edits += 1) {
    const current = (await gh(['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'])).trim()
    const highest = highestVersionTag(publishedStable(await listReleases(repo)))
    if (!highest || current === highest) {
      say(`Latest is ${current}`)
      return
    }
    // Checked after every edit, the last one included, before giving up.
    if (edits === MAX_EDITS) break
    lock.check()
    say(`Latest is ${current}, but the highest published release is ${highest}; making ${highest} Latest`)
    await gh(['release', 'edit', highest, '--repo', repo, '--latest'])
    await sleep((edits + 1) * 2000)
  }
  throw new Error('Latest kept changing while it was being checked; run "pnpm release publish <tag>" again to check it')
}

async function publishCommand(tag, options) {
  if (!isVersionTag(tag)) throw new Error(`publish needs a tag like v1.2.3, not ${tag ?? 'nothing'}`)
  const { root, commonDir, repo } = await repoContext()
  const commit = (await remoteTags(root)).get(tag)
  if (!commit) throw new Error(`origin has no tag ${tag}`)
  await ensureCommit(commit, root)
  const build = JSON.parse(await git(['show', `${commit}:package.json`], { cwd: root })).build
  const findRelease = async () => releaseForTag(await listReleases(repo), tag)

  const existing = await findRelease()
  if (existing && !existing.draft) {
    const problems = await checkAssets(repo, tag, existing, build)
    if (problems.length > 0) {
      throw new Error(`${tag} is already published but is not complete or consistent:\n  - ${problems.join('\n  - ')}\nIt was not changed.`)
    }
    say(`${tag} is already published and complete`)
    const lock = await Lock.take(commonDir)
    try {
      await ensureLatest(repo, lock)
    } finally {
      await lock.free()
    }
    return
  }

  await waitForRun('release.yml', tag, { event: 'push', headSha: commit, appearMs: 10 * MINUTE, finishMs: 3 * 60 * MINUTE })
  await waitForRun('release-unix.yml', tag, { event: 'workflow_dispatch', headSha: commit, appearMs: 10 * MINUTE, finishMs: 3 * 60 * MINUTE })
  const active = [
    ...(await listRuns('release.yml', tag)).filter(isActiveRun),
    ...(await listRuns('release-unix.yml', tag)).filter((run) => run.event !== 'release' && isActiveRun(run)),
  ]
  if (active.length > 0) {
    throw new Error(`Another build for ${tag} is still running (${active.map((run) => run.url).join(', ')}). Run "pnpm release publish ${tag}" again once it ends.`)
  }

  const lock = await Lock.take(commonDir)
  try {
    const release = await findRelease()
    if (!release) throw new Error(`There is no release for ${tag}`)
    if (!release.draft) throw new Error(`${tag} was published by someone else meanwhile; run "pnpm release publish ${tag}" again to check it`)
    const problems = await checkAssets(repo, tag, release, build)
    if (problems.length > 0) {
      throw new Error(`The ${tag} draft is not complete or consistent, so it was not published:\n  - ${problems.join('\n  - ')}\nRelease a new version instead.`)
    }
    const latest = shouldBeLatest(tag, publishedStable(await listReleases(repo)))
    const args = ['release', 'edit', tag, '--repo', repo, '--draft=false', latestFlag(latest)]
    if (options.notesFile) args.push('--notes-file', options.notesFile)
    lock.check()
    await gh(args, { attempts: 1 })
    say(`published ${tag}${latest ? ' as Latest' : ' (not Latest: a higher release is already published)'}`)
    await ensureLatest(repo, lock)
  } finally {
    await lock.free()
  }
}

// --- command line ----------------------------------------------------------------------------------------------------

const USAGE = `Usage:
  pnpm release tag [--dry-run] [--version x.y.z] [--allow-same-base]
  pnpm release publish vX.Y.Z [--notes-file file]`

// The options each command takes; anything else is refused, so `publish --dry-run` cannot publish.
const COMMAND_OPTIONS = {
  tag: { '--dry-run': 'flag', '--allow-same-base': 'flag', '--version': 'value' },
  publish: { '--notes-file': 'value' },
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command, positional: [] }
  const allowed = COMMAND_OPTIONS[command] ?? {}
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (!arg.startsWith('-')) {
      options.positional.push(arg)
      continue
    }
    const kind = allowed[arg]
    if (!kind) throw new Error(`${command ?? 'release'} does not take ${arg}\n${USAGE}`)
    if (kind === 'flag') {
      if (arg === '--dry-run') options.dryRun = true
      else options.allowSameBase = true
      continue
    }
    const value = rest[(i += 1)]
    if (value === undefined || value.startsWith('-')) throw new Error(`${arg} needs a value`)
    if (arg === '--version') options.version = value
    else options.notesFile = path.resolve(value)
  }
  return options
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.command === 'tag' && options.positional.length === 0) return tagCommand(options)
  if (options.command === 'publish' && options.positional.length === 1) return publishCommand(options.positional[0], options)
  if (!options.command || options.command === '--help' || options.command === 'help') {
    console.log(USAGE)
    return
  }
  throw new Error(USAGE)
}

// Early Node 24 releases lack import.meta.main. Resolve symlinks on both sides there.
const isMain = import.meta.main ?? (
  process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)
)
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`release: ${error.message}`)
    process.exitCode = 1
  })
}
