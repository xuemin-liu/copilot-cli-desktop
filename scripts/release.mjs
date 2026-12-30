#!/usr/bin/env node
// Cuts and publishes releases so that several people or agents asking at about the same time cannot step on each other.
//
//   pnpm release tag [--dry-run] [--version x.y.z] [--allow-same-base]
//       Tags the next version from current origin/main. Works in a throwaway worktree (never the checkout you are in),
//       changes only package.json's version, and pushes only the new tag, never with force.
//   pnpm release publish vX.Y.Z [--notes-file file]
//       Waits for that tag's release builds, checks the draft holds one complete, consistent build per platform, and
//       publishes it, making it Latest only when it is the highest release. Safe to run again: it resumes or does nothing.
//   node scripts/release.mjs release-main | finalize
//       Internal to the serialized main CI and release jobs.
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
  nextVersionTag,
  onlyFinalizeFailed,
  overtakingTag,
  parseLsRemoteTags,
  pickRun,
  publishedStable,
  releaseForTag,
  setPackageVersion,
  shouldBeLatest,
  verifyReleaseAssets,
  workflowRelease,
} from './release-lib.mjs'
import { gh, ghJson, listReleases, tagCommit } from './release-guard.mjs'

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

/** Unlike gitOk, only git's own "no" (exit code 1) is a no: a missing commit or a broken repository is an error. */
export async function isAncestorOrEqual(a, b, root) {
  if (a === b) return true
  try {
    await git(['merge-base', '--is-ancestor', a, b], { cwd: root })
    return true
  } catch (error) {
    if (error.code === 1) return false
    throw error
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

async function remoteMain(root) {
  const sha = (await git(['ls-remote', 'origin', 'refs/heads/main'], { cwd: root })).split(/\s+/)[0]
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('Could not read origin main')
  return sha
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
  // Each main job has a fresh clone and the GitHub concurrency group serializes writers.
  const lock = options.testedSha ? null : await Lock.take(commonDir)
  let worktree = null
  try {
    const mainSha = await remoteMain(root)
    // CI releases exactly the commit it tested, even when main has moved on. By hand, it is the newest one.
    const base = options.testedSha ?? mainSha
    await git(['fetch', '--no-tags', '--quiet', 'origin', mainSha], { cwd: root })

    const tags = await remoteTags(root)
    const releases = await listReleases(repo)
    const releaseTags = releases.map((release) => release.tag_name)
    const bases = new Map()
    const baseOfTag = async (name) => {
      const sha = tags.get(name)
      if (!sha) return null
      if (!bases.has(name)) bases.set(name, await localReleaseBase(name, sha, root))
      return bases.get(name)
    }
    if (options.testedSha) {
      const newer = await overtakingTag({
        testedSha: base,
        mainSha,
        tags: tags.keys(),
        releases,
        baseOf: baseOfTag,
        isAncestorOrEqual: (a, b) => isAncestorOrEqual(a, b, root),
      })
      if (newer) {
        say(`${newer} already contains this commit, so nothing was tagged. If its release is unfinished, continue that one.`)
        return
      }
    }

    // A release (a draft made by hand, say) can name a tag that does not exist yet: its number is taken too.
    const tag = nextVersionTag([...tags.keys(), ...releaseTags], options.version)
    say(`next version ${tag}, from main ${base.slice(0, 12)}`)
    const drafts = draftOnlyTags(releases)
    const problems = await checkReleaseOrder({
      tag,
      tagBase: base,
      mainSha,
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
          if (options.testedSha) {
            say(`${name} already exists for this commit`)
            if (releaseTags.includes(name)) return
            return { repo, tag: name, commit: tags.get(name) }
          }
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
    lock?.check()
    if (options.testedSha) {
      const latest = await remoteMain(root)
      await ensureCommit(latest, root)
      if (!(await isAncestorOrEqual(base, latest, root))) throw new Error(`The tested commit ${base} is no longer on main (${latest})`)
    }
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
    say(`With RELEASE_AUTO_PUBLISH=true, GitHub publishes after verification. To publish manually or verify: pnpm release publish ${tag}`)
    return { repo, tag, commit }
  } finally {
    if (worktree) {
      await git(['worktree', 'remove', '--force', worktree], { cwd: root }).catch(() => {})
      await rm(worktree, { recursive: true, force: true }).catch(() => {})
      await git(['worktree', 'prune'], { cwd: root }).catch(() => {})
    }
    await lock?.free()
  }
}

// Never retag on a retry. If the dispatch response was lost, first look for the original run.
export async function releaseMain(env, head, cut = tagCommand, runs = listRuns, send = gh) {
  const asked = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.RELEASE_DISPATCH === 'true'
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_JOB !== 'release-main' || (env.GITHUB_EVENT_NAME !== 'schedule' && !asked) ||
      env.GITHUB_REF !== 'refs/heads/main' || !/^[a-f0-9]{40}$/.test(head) || env.GITHUB_SHA !== head) {
    throw new Error('Expected a daily or requested CI run on a checked-out main commit')
  }
  const target = await cut({ testedSha: head })
  if (!target) return
  const { repo, tag, commit } = target
  const previous = (await runs(repo, 'release.yml', tag)).find(run => run.headSha === commit && windowsReleaseRun(run))
  if (previous) {
    say(`Already started ${tag}: ${previous.url}. Retry failed jobs there if needed.`)
    return
  }
  const id = (await send([
    'api', '--method', 'POST', '-H', 'X-GitHub-Api-Version: 2026-03-10',
    `repos/${repo}/actions/workflows/release.yml/dispatches`,
    '-f', `ref=${tag}`, '-f', `inputs[release_commit]=${commit}`, '--jq', '.workflow_run_id',
  ], { attempts: 1 })).trim()
  if (!/^[1-9]\d*$/.test(id)) throw new Error(`No release run ID returned for ${tag}`)
  say(`Started ${tag} at ${commit}: https://github.com/${repo}/actions/runs/${id}`)
}

// --- publish ---------------------------------------------------------------------------------------------------------

async function listRuns(repo, workflow, tag) {
  const pages = await ghJson([
    'api', '--paginate', '--slurp',
    `repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(tag)}&per_page=100`,
  ])
  return pages.flatMap((page) => page.workflow_runs).map((run) => {
    if (run.path !== `.github/workflows/${workflow}` || run.head_branch !== tag) throw new Error('Unexpected release workflow or ref')
    return {
      databaseId: run.id, event: run.event, actor: run.actor?.login, headSha: run.head_sha, createdAt: run.created_at,
      status: run.status, conclusion: run.conclusion, attempt: run.run_attempt, url: run.html_url,
    }
  })
}

const github = { listRuns, listReleases, tagCommit, gh, ghJson, sleep, now: Date.now }
const BUILD_WAIT = 180 * MINUTE

function windowsReleaseRun(run) {
  return run.event === 'push' || (run.event === 'workflow_dispatch' && run.actor === 'github-actions[bot]')
}

async function waitForRun(api, { repo, tag, commit }, workflow, event, runId, finishBy = api.now() + BUILD_WAIT) {
  const listingWindow = 10 * MINUTE
  const appearBy = api.now() + listingWindow
  const trackDispatch = workflow === 'release-unix.yml' && event === 'workflow_dispatch' &&
    Number.isSafeInteger(runId) && runId > 0
  const resume = `Run "pnpm release publish ${tag}" again to resume.`
  let lastSeen = null
  let announced = null
  for (;;) {
    // Listing by ref also tolerates a newly dispatched run taking a moment to appear.
    const runs = await api.listRuns(repo, workflow, tag)
    const now = api.now()
    if (workflow === 'release.yml' && runs.some(r => r.headSha === commit && windowsReleaseRun(r) && r.event === 'workflow_dispatch')) {
      event = 'workflow_dispatch'
    }
    const candidates = workflow === 'release.yml' ? runs.filter(windowsReleaseRun) : runs
    const run = runId ? candidates.find((r) => r.databaseId === runId) : pickRun(candidates, { event, headSha: commit })
    if (run && (run.event !== event || run.headSha !== commit)) throw new Error(`Wrong event or commit for ${run.url}`)
    const url = run && (run.url ?? lastSeen?.url ?? `run ${run.databaseId}`)
    const detail = run && `${run.status} (${url})`
    if (!run && lastSeen) {
      if (now - lastSeen.at >= listingWindow) {
        throw new Error(`${workflow} run ${runId} for ${tag} disappeared from the listing. Last seen ${lastSeen.detail}. ${resume}`)
      }
      if (announced !== 'missing') {
        say(`${workflow} run ${runId} missing from the listing. Last seen ${lastSeen.detail}.`)
        announced = 'missing'
      }
    } else if (!run && now >= appearBy) {
      throw new Error(`No ${workflow} run (${event}) for ${tag} at ${commit.slice(0, 12)} appeared. ${resume}`)
    } else if (run && announced === 'missing') {
      say(`${workflow} run ${runId} reappeared: ${detail}`)
      announced = run.status
    }
    if (run && !isActiveRun(run)) {
      if (run.status !== 'completed') throw new Error(`Unexpected status for ${run.url}: ${run.status}`)
      if (run.conclusion !== 'success' && workflow === 'release.yml') {
        const { jobs } = await api.ghJson(['api', `repos/${repo}/actions/runs/${run.databaseId}/jobs?filter=latest&per_page=100`])
        if (onlyFinalizeFailed(jobs, run)) {
          say('Only final publication failed. Rechecking the completed builds for manual recovery.')
          return run
        }
      }
      if (run.conclusion !== 'success') {
        throw new Error(
          `${workflow} for ${tag} ended ${run.conclusion} (${run.url}). If a re-run can succeed ` +
            `(a cancelled or flaky run), use "Re-run failed jobs" on it and then run "pnpm release publish ${tag}" again; ` +
            'otherwise fix the cause and release a new version.',
        )
      }
      return run
    }
    // Only a validated active dispatch can extend the listing window. Never extend the publication deadline.
    if (run && trackDispatch) lastSeen = { at: now, url, detail }
    if (now >= finishBy) {
      const state = detail ?? (lastSeen ? `missing. Last seen ${lastSeen.detail}` : 'missing')
      throw new Error(`${workflow} for ${tag} is still ${state}. ${resume}`)
    }
    if (run && announced !== run.status) {
      say(`waiting for ${workflow}: ${detail}`)
      announced = run.status
    }
    await api.sleep(MINUTE)
  }
}

async function checkAssets(api, { repo, tag, build }, release) {
  const texts = {}
  for (const asset of release.assets) {
    if (/^(latest.*\.yml|SHA256SUMS-.*\.txt)$/.test(asset.name)) {
      texts[asset.name] = await api.gh(['api', `repos/${repo}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'])
    }
  }
  return verifyReleaseAssets({ version: tag.slice(1), build, assets: release.assets, texts })
}

/**
 * Makes releases/latest the highest published stable release, as another clone may have published meanwhile. Reads Latest
 * before listing the releases, and checks again after every change, so a stale list cannot leave Latest pointing back:
 * whichever run changes Latest last also verifies it last.
 */
async function ensureLatest(api, repo, checkWrite) {
  const MAX_EDITS = 5
  for (let edits = 0; ; edits += 1) {
    const current = (await api.gh(['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'])).trim()
    const highest = highestVersionTag(publishedStable(await api.listReleases(repo)))
    if (!highest || current === highest) {
      say(`Latest is ${current}`)
      return
    }
    // Checked after every edit, the last one included, before giving up.
    if (edits === MAX_EDITS) break
    checkWrite()
    say(`Latest is ${current}, but the highest published release is ${highest}; making ${highest} Latest`)
    await api.gh(['release', 'edit', highest, '--repo', repo, '--latest'], { attempts: 1 })
    await api.sleep((edits + 1) * 2000)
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
  return publishRelease({ repo, tag, commit, build, commonDir, notesFile: options.notesFile })
}

// Re-read both run lists just before publication. Only the job finishing its own tag push may still be running.
async function checkRuns(api, { repo, tag, commit, workflow }, windows, unix) {
  const pushes = await api.listRuns(repo, 'release.yml', tag)
  const builds = await api.listRuns(repo, 'release-unix.yml', tag)
  const parent = pushes.find((run) => run.databaseId === (workflow?.runId ?? windows.databaseId))
  const child = builds.find((run) => run.databaseId === unix.databaseId)
  if (
    !parent || !windowsReleaseRun(parent) || parent.event !== (workflow?.event ?? windows?.event) || parent.headSha !== commit ||
    (workflow
      ? parent.status !== 'in_progress' || parent.attempt !== workflow.attempt
      : parent.status !== 'completed' || parent.attempt !== windows.attempt || parent.conclusion !== windows.conclusion)
  ) throw new Error(`The originating release.yml run for ${tag} changed`)
  if (
    child?.event !== 'workflow_dispatch' || child.headSha !== commit || child.attempt !== unix.attempt ||
    child.status !== 'completed' || child.conclusion !== 'success'
  ) throw new Error(`The verified release-unix.yml run for ${tag} changed`)
  const active = [...pushes, ...builds].filter((run) => run.databaseId !== workflow?.runId && run.status !== 'completed')
  if (active.length) throw new Error(`Another build for ${tag} is still running (${active.map((run) => run.url).join(', ')})`)
}

/** Shared by the local publisher and the final step of a pushed tag. No dependency installation in the write job. */
export async function publishRelease(context, api = github) {
  const { repo, tag, commit, workflow, commonDir, notesFile } = context
  const deadline = workflow ? api.now() + BUILD_WAIT : undefined
  const findRelease = async () => releaseForTag(await api.listReleases(repo), tag)
  const existing = await findRelease()
  let windows, unix
  if (workflow || !existing || existing.draft) {
    if (!workflow) windows = await waitForRun(api, context, 'release.yml', 'push')
    unix = await waitForRun(api, context, 'release-unix.yml', 'workflow_dispatch', workflow?.unixId, deadline)
  }

  // The workflow has per-tag concurrency. Local worktrees share a filesystem lock only during the write phase.
  const lock = workflow ? null : await Lock.take(commonDir)
  const checkWrite = () => {
    lock?.check()
    if (deadline !== undefined && api.now() >= deadline) throw new Error('Release publication deadline expired')
  }
  try {
    const release = await findRelease()
    if (!release) throw new Error(`There is no release for ${tag}`)
    if (existing && existing.id !== release.id) throw new Error(`The release for ${tag} was replaced`)
    const problems = await checkAssets(api, context, release)
    if (problems.length > 0) {
      throw new Error(`The ${tag} release is not complete or consistent:\n  - ${problems.join('\n  - ')}\nIt was not changed.`)
    }
    if (workflow || release.draft) {
      if (!unix || release.prerelease) throw new Error(`Unexpected draft state for ${tag}`)
      await checkRuns(api, context, windows, unix)
    }
    const releases = await api.listReleases(repo)
    const current = releaseForTag(releases, tag)
    if (current?.id !== release.id || current.prerelease !== release.prerelease ||
        JSON.stringify(current.assets) !== JSON.stringify(release.assets)) {
      throw new Error(`The release for ${tag} changed during verification`)
    }
    if (await api.tagCommit(repo, tag) !== commit) throw new Error(`The tag ${tag} moved during verification`)
    if (!current.draft) {
      // This includes publication by the workflow while a local invocation was waiting.
      say(`${tag} is already published and complete`)
    } else {
      if (!release.draft || !Number.isSafeInteger(current.id)) throw new Error(`Unexpected draft for ${tag}`)
      const latest = shouldBeLatest(tag, publishedStable(releases))
      // Updating a draft without tag_name can detach it from its tag. Bind both the request and the result.
      const args = [
        'api', '--method', 'PATCH', `repos/${repo}/releases/${current.id}`,
        '-f', `tag_name=${tag}`, '-F', 'draft=false', '-f', `make_latest=${latest}`,
        '--jq', '{id, tag_name, draft, prerelease}',
      ]
      if (notesFile) args.push('-F', `body=@${notesFile}`)
      checkWrite()
      const result = JSON.parse(await api.gh(args, { attempts: 1 }))
      if (result.id !== current.id || result.tag_name !== tag || result.draft !== false || result.prerelease !== false) {
        throw new Error(`GitHub did not confirm publication of release ${current.id} as ${tag}. Check the release before retrying.`)
      }
      say(`published ${tag}${latest ? ' as Latest' : ' (a higher release is already published)'}`)
    }
    await ensureLatest(api, repo, checkWrite)
  } finally {
    await lock?.free()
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
  if (options.command === 'release-main' && options.positional.length === 0) {
    return releaseMain(process.env, await git(['rev-parse', 'HEAD']))
  }
  if (options.command === 'finalize' && options.positional.length === 0) {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'))
    return publishRelease(workflowRelease(process.env, await git(['rev-parse', 'HEAD']), pkg))
  }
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
