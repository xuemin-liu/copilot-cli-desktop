#!/usr/bin/env node
// Release checks run by the release workflows (and by scripts/release.mjs). Only node: modules and release-lib.mjs may be
// imported: the workflows run this from a sparse checkout with no dependencies installed.
//
//   release-guard.mjs --self-check
//   release-guard.mjs order --repo owner/name --tag vX.Y.Z
//   release-guard.mjs platform-state --repo owner/name --tag vX.Y.Z --platform mac|linux|win [--github-output]
//                     [--allow-missing]   (a tag with no release yet counts as empty)
//   release-guard.mjs local --platform mac|linux|win --dir release
//
// Every GitHub API call is retried three times and any failure fails the check: nothing proceeds on a guess.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { appendFile, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ORDER_RECOVERY,
  checkReleaseCommitShape,
  checkReleaseOrder,
  classifyAsset,
  draftOnlyTags,
  existingReleaseBase,
  expectedInventory,
  formatSha256Sums,
  highestVersionTag,
  isVersionTag,
  parseUpdateMetadata,
  platformFiles,
  platformState,
  publishedStable,
  releaseForTag,
} from './release-lib.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function run(command, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${command} ${args.join(' ')} failed: ${(stderr || error.message).trim()}`
        reject(error)
      } else resolve(stdout)
    })
    if (input !== undefined) child.stdin.end(input)
  })
}

export const isNotFound = (error) => /HTTP 404/.test(error?.message ?? '')

/** `gh` with three attempts; a 404 is an answer, not a failure, so it is not retried. */
export async function gh(args, { attempts = 3, delayMs = 5000 } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run('gh', args)
    } catch (error) {
      lastError = error
      if (isNotFound(error)) break
      if (attempt < attempts) await sleep(delayMs)
    }
  }
  throw lastError
}

export async function ghJson(args) {
  return JSON.parse(await gh(args))
}

/** Every release the token can see (drafts only with write access): [{ tag_name, draft, prerelease, id, assets }]. */
export async function listReleases(repo) {
  const out = await gh([
    'api',
    '--paginate',
    `repos/${repo}/releases?per_page=100`,
    '--jq',
    '.[] | {tag_name, draft, prerelease, id, assets: [.assets[] | {id, name, size, digest, state}]}',
  ])
  return out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

/** The commit a tag points to, peeling annotated tags. */
export async function tagCommit(repo, tag) {
  let object = await ghJson(['api', `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`, '--jq', '.object'])
  for (let depth = 0; object.type === 'tag'; depth += 1) {
    if (depth > 5) throw new Error(`Tag ${tag} does not resolve to a commit`)
    object = await ghJson(['api', `repos/${repo}/git/tags/${object.sha}`, '--jq', '.object'])
  }
  if (object.type !== 'commit') throw new Error(`Tag ${tag} points to a ${object.type}, not a commit`)
  return object.sha
}

/** { sha, parents: [sha], files: [{ filename, additions, deletions, patch }] } of a commit. */
export async function commitInfo(repo, sha) {
  return ghJson([
    'api',
    `repos/${repo}/commits/${sha}`,
    '--jq',
    '{sha, parents: [(.parents // [])[].sha], files: [(.files // [])[] | {filename, status, additions, deletions, patch}]}',
  ])
}

export async function isAncestorOrEqualRemote(repo, a, b) {
  if (a === b) return true
  const status = (await gh(['api', `repos/${repo}/compare/${a}...${b}`, '--jq', '.status'])).trim()
  return status === 'ahead' || status === 'identical'
}

async function mainSha(repo) {
  return (await gh(['api', `repos/${repo}/git/ref/heads/main`, '--jq', '.object.sha'])).trim()
}

async function orderCommand({ repo, tag }) {
  if (!isVersionTag(tag)) throw new Error(`${tag} is not a vMAJOR.MINOR.PATCH tag`)
  const commit = await tagCommit(repo, tag)
  const info = await commitInfo(repo, commit)
  const problems = checkReleaseCommitShape({ tag, parents: info.parents, files: info.files })
  const releases = await listReleases(repo)
  if (info.parents.length === 1) {
    const bases = new Map()
    const baseOf = async (name) => {
      if (!bases.has(name)) {
        let commit
        try {
          commit = await tagCommit(repo, name)
        } catch (error) {
          if (!isNotFound(error)) throw error
          bases.set(name, null)
          return null
        }
        bases.set(name, existingReleaseBase(name, await commitInfo(repo, commit)))
      }
      return bases.get(name)
    }
    const drafts = draftOnlyTags(releases)
    problems.push(
      ...(await checkReleaseOrder({
        tag,
        tagBase: info.parents[0],
        mainSha: await mainSha(repo),
        releaseTags: releases.map((release) => release.tag_name),
        baseOf,
        isDraft: (name) => drafts.has(name),
        isAncestorOrEqual: (a, b) => isAncestorOrEqualRemote(repo, a, b),
      })),
    )
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${tag}: ${problem}`)
    console.error(ORDER_RECOVERY)
    process.exitCode = 1
    return
  }
  console.log(`${tag} (${commit}) is in order with every existing release.`)
}

async function platformStateCommand({ repo, tag, platform, githubOutput, allowMissing }) {
  platformFiles(platform)
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  if (`v${pkg.version}` !== tag) throw new Error(`package.json here is version ${pkg.version}, not ${tag}`)
  const expected = expectedInventory(pkg.version, pkg.build)[platform]
  const releases = await listReleases(repo)
  const release = releaseForTag(releases, tag)
  if (!release && !allowMissing) throw new Error(`No release for ${tag} is visible to this token`)
  const state = release ? platformState(release.assets, platform, expected) : 'empty'
  const label = !release ? 'missing' : release.draft ? 'draft' : 'published'
  if (state === 'partial') {
    const mine = release.assets.map((asset) => asset.name).filter((name) => classifyAsset(name) === platform)
    console.error(
      `::error::The ${label} release ${tag} has some ${platform} files (${mine.join(', ')}) but not a complete set. ` +
        'Release files are never replaced: release a new version, or delete these files from the draft by hand and run again.',
    )
    process.exitCode = 1
    return
  }
  if (state === 'complete') console.log(`::notice::The ${label} release ${tag} already has the ${platform} build; nothing to upload.`)
  else if (!release) console.log(`There is no release for ${tag} yet; the ${platform} files will be uploaded.`)
  else console.log(`The ${label} release ${tag} has no ${platform} files yet; they will be uploaded.`)
  if (githubOutput) {
    if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is not set')
    await appendFile(process.env.GITHUB_OUTPUT, `skip=${state === 'complete'}\n`)
    if (!release) {
      const previous = highestVersionTag(publishedStable(releases))
      await appendFile(process.env.GITHUB_OUTPUT, `new_release=true\nprevious=${previous ?? ''}\n`)
    }
  }
}

async function hashFile(file, algorithm, encoding) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest(encoding)
}

async function localCommand({ platform, dir }) {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  const { metadata, sums } = platformFiles(platform)
  const inventory = expectedInventory(pkg.version, pkg.build)[platform].filter((name) => name !== sums)
  const present = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name)
  const problems = []
  for (const name of inventory) if (!present.includes(name)) problems.push(`${name} was not built`)
  for (const name of present) {
    if (classifyAsset(name) === platform && name !== sums && !inventory.includes(name)) {
      problems.push(`${name} was built but is not in the expected ${platform} files`)
    }
  }
  if (present.includes(metadata)) {
    const meta = parseUpdateMetadata(await readFile(path.join(dir, metadata), 'utf8'))
    if (meta.version !== pkg.version) problems.push(`${metadata} is for version ${meta.version}, not ${pkg.version}`)
    if (meta.files.length === 0) problems.push(`${metadata} lists no files`)
    for (const file of meta.files) {
      if (typeof file.url !== 'string' || !file.url) {
        problems.push(`${metadata} has a file entry without a url`)
        continue
      }
      const local = path.join(dir, file.url)
      if (!present.includes(file.url)) {
        problems.push(`${metadata} names ${file.url}, which was not built`)
        continue
      }
      if ((await stat(local)).size !== file.size) problems.push(`${file.url} is not the size ${metadata} says`)
      if ((await hashFile(local, 'sha512', 'base64')) !== file.sha512) problems.push(`${file.url} does not match its sha512 in ${metadata}`)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`)
    process.exitCode = 1
    return
  }
  const entries = []
  for (const name of inventory) entries.push([name, await hashFile(path.join(dir, name), 'sha256', 'hex')])
  await writeFile(path.join(dir, sums), formatSha256Sums(entries))
  console.log(`${metadata} matches the built files; wrote ${sums} for ${entries.length} files.`)
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = { command }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--allow-missing') options.allowMissing = true
    else if (arg === '--github-output') options.githubOutput = true
    else if (['--repo', '--tag', '--platform', '--dir'].includes(arg)) {
      if (rest[i + 1] === undefined) throw new Error(`${arg} needs a value`)
      options[arg.slice(2)] = rest[(i += 1)]
    } else throw new Error(`Unknown argument ${arg}`)
  }
  return options
}

function need(options, ...names) {
  for (const name of names) if (!options[name]) throw new Error(`${options.command} needs --${name}`)
}

async function main(argv) {
  const options = parseArgs(argv)
  switch (options.command) {
    case '--self-check':
      // Loads every module the workflows need and exercises the rules once, so a broken import fails a pull request.
      if (expectedInventory('1.2.3', JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).build).mac.length === 0) {
        throw new Error('The release inventory is empty')
      }
      console.log('release-guard: ok')
      return
    case 'order':
      need(options, 'repo', 'tag')
      return orderCommand(options)
    case 'platform-state':
      need(options, 'repo', 'tag', 'platform')
      return platformStateCommand(options)
    case 'local':
      need(options, 'platform', 'dir')
      return localCommand(options)
    default:
      throw new Error('Usage: release-guard.mjs --self-check | order | platform-state | local (see the header of this file)')
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  })
}
