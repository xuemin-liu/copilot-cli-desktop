// Pure release rules shared by scripts/release.mjs (run by people and agents) and scripts/release-guard.mjs (run by the
// release workflows). Only node: modules may be imported here: the workflows run the guard from a sparse checkout with no
// dependencies installed.

const VERSION_TAG = /^v(\d+)\.(\d+)\.(\d+)$/

/** Parses `vMAJOR.MINOR.PATCH`; anything else (prereleases, other tags) is not a release tag and returns null. */
export function parseVersionTag(name) {
  const match = VERSION_TAG.exec(String(name))
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function isVersionTag(name) {
  return parseVersionTag(name) !== null
}

/** Semver order of two release tags (v0.1.99 < v0.1.100). Both must be release tags. */
export function compareVersionTags(a, b) {
  const x = parseVersionTag(a)
  const y = parseVersionTag(b)
  if (!x || !y) throw new Error(`Not a release tag: ${!x ? a : b}`)
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch
}

/** The highest release tag among `names`, ignoring other names, or null. */
export function highestVersionTag(names) {
  let best = null
  for (const name of names) {
    if (!isVersionTag(name)) continue
    if (best === null || compareVersionTags(name, best) > 0) best = name
  }
  return best
}

/**
 * The tag for the next release: the highest existing release tag plus one patch, or `requested` (x.y.z or vx.y.z), which
 * must be higher than every existing release tag.
 */
export function nextVersionTag(existingTags, requested) {
  const highest = highestVersionTag(existingTags)
  if (requested) {
    const tag = requested.startsWith('v') ? requested : `v${requested}`
    if (!isVersionTag(tag)) throw new Error(`--version must look like 1.2.3, not ${requested}`)
    if (highest && compareVersionTags(tag, highest) <= 0) {
      throw new Error(`${tag} is not higher than the highest existing tag ${highest}`)
    }
    return tag
  }
  if (!highest) throw new Error('No vMAJOR.MINOR.PATCH tag exists to count from; pass --version')
  const v = parseVersionTag(highest)
  return `v${v.major}.${v.minor}.${v.patch + 1}`
}

/**
 * Parses `git ls-remote --tags` output into tag name -> commit SHA. An annotated tag is listed twice, as the tag object
 * and as `<name>^{}` with the commit it points to; the commit wins.
 */
export function parseLsRemoteTags(text) {
  const tags = new Map()
  const peeled = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-f]{40,64})\s+refs\/tags\/(.+)$/.exec(line.trim())
    if (!match) continue
    const [, sha, ref] = match
    if (ref.endsWith('^{}')) peeled.set(ref.slice(0, -3), sha)
    else tags.set(ref, sha)
  }
  for (const [name, sha] of peeled) tags.set(name, sha)
  return tags
}

/**
 * The order rule. A tag may get a release only when
 *   (a) it is higher than every other release (draft or published; its own release is ignored, so a rerun can pass),
 *   (b) its base (the first parent of its release commit) is on main, and
 *   (c) the base of the newest other release is contained in its base, and so is the base of the newest published
 *       release when a draft is newer than it (a draft cut from an old commit must not hide a published release).
 * Only releases count. Existing tags use their own commit unless it is a version-only release commit.
 * Cutting from current main works once missing published tags and off-main release bases are resolved.
 *
 * `isAncestorOrEqual(a, b)` answers whether commit a is an ancestor of, or equal to, commit b. `baseOf(name)` returns
 * null when the release's tag does not exist: a draft made by hand before its tag only reserves its number, so (c) then
 * uses the next lower release; a published release without a tag fails closed. `isDraft(name)` tells them apart.
 * Returns a list of problems; empty means the order is fine.
 */
export async function checkReleaseOrder({ tag, tagBase, mainSha, releaseTags, baseOf, isAncestorOrEqual, isDraft = () => false }) {
  if (!isVersionTag(tag)) return [`${tag} is not a vMAJOR.MINOR.PATCH tag`]
  const problems = []
  const others = [...new Set(releaseTags)].filter((name) => isVersionTag(name) && name !== tag)
  const higher = others.filter((name) => compareVersionTags(name, tag) > 0).sort(compareVersionTags)
  if (higher.length > 0) {
    const shown = higher.length > 3 ? `${higher.slice(-3).join(', ')} and ${higher.length - 3} more` : higher.join(', ')
    problems.push(`a higher release already exists (${shown}), so ${tag} would be out of order`)
  }
  if (!(await isAncestorOrEqual(tagBase, mainSha))) {
    problems.push(`the base of ${tag} (${tagBase}) is not on main`)
  }
  if (higher.length === 0) {
    // Newest first: every tagged draft down to, and including, the newest published release.
    for (const other of [...others].sort(compareVersionTags).reverse()) {
      const otherBase = await baseOf(other)
      if (otherBase === null) {
        if (isDraft(other)) continue
        problems.push(
          `the published release ${other} has no tag, so ${tag} cannot be checked against it. Restore tag ${other} at ` +
            'its original release commit (the commit its release was built from) and retry; a new tag cannot pass until then',
        )
        break
      }
      if (!(await isAncestorOrEqual(otherBase, tagBase))) {
        const draft = isDraft(other)
        if (!(await isAncestorOrEqual(otherBase, mainSha))) {
          const recovery = draft
            ? 'Delete that draft (its tag can stay) or merge its base into main, then retry'
            : 'Merge its source into main before retrying'
          problems.push(
            `the ${draft ? 'draft' : 'published'} release ${other} was built from ${otherBase}, which is not on main. ${recovery}`,
          )
        } else {
          problems.push(
            `the base of ${tag} (${tagBase}) does not contain the base of ${draft ? 'the draft' : 'the published'} ` +
              `release ${other} (${otherBase}), so ${tag} would ship without changes ${other} already has`,
          )
        }
      }
      if (!isDraft(other)) break
    }
  }
  return problems
}

/**
 * For a release of a commit that CI has just tested: main may have moved on meanwhile. Throws when the commit is no
 * longer on main. Returns the tag that overtook it (its base is on main and already contains the commit), or null.
 * Tags count even without a release: the draft appears only after the Windows build, and until then an older commit
 * could take the next version number and shut the newer one out. `isAncestorOrEqual` must throw when it cannot tell.
 */
export async function overtakingTag({ testedSha, mainSha, tags, releases, baseOf, isAncestorOrEqual }) {
  if (!(await isAncestorOrEqual(testedSha, mainSha))) {
    throw new Error(`The tested commit ${testedSha} is no longer on main (${mainSha})`)
  }
  const published = new Set(releases.filter((release) => !release.draft).map((release) => release.tag_name))
  const names = [...new Set([...tags, ...releases.map((release) => release.tag_name)])].filter(isVersionTag)
  for (const name of names.sort(compareVersionTags).reverse()) {
    const base = await baseOf(name)
    // A base that is not on main is a problem for checkReleaseOrder to report, not a reason to stop quietly.
    if (base && base !== testedSha && (await isAncestorOrEqual(base, mainSha)) && (await isAncestorOrEqual(testedSha, base))) {
      return name
    }
    if (published.has(name)) break
  }
  return null
}

/** How to recover from an order refusal, printed with it. */
export const ORDER_RECOVERY =
  'Do not delete or move tags. Unless a problem above says otherwise, cut a new release from current main ' +
  '(pnpm release tag).'

/**
 * The release commit shape: one parent, and the only change is the "version" line of package.json, set to the tag's
 * version. `files` are the changed files as GitHub's commit API or `git diff --numstat` report them:
 * [{ filename, additions, deletions, patch? }]. Returns a list of problems.
 */
export function checkReleaseCommitShape({ tag, parents, files }) {
  const problems = []
  if (!Array.isArray(parents) || parents.length !== 1) {
    problems.push(`the release commit must have exactly one parent, not ${parents?.length ?? 0}`)
  }
  const version = tag.replace(/^v/, '')
  if (!Array.isArray(files) || files.length !== 1 || files[0].filename !== 'package.json') {
    const names = (files ?? []).map((file) => file.filename).join(', ') || 'nothing'
    problems.push(`the release commit must change only package.json, not ${names}`)
    return problems
  }
  const [file] = files
  if (file.status && file.status !== 'modified') {
    problems.push('the release commit must modify the existing package.json')
  }
  if (file.additions !== 1 || file.deletions !== 1) {
    problems.push(`the release commit must change one line of package.json, not +${file.additions}/-${file.deletions}`)
  }
  if (typeof file.patch !== 'string') {
    problems.push('the release commit diff could not be read, so its change to package.json cannot be checked')
  } else {
    const added = file.patch.split(/\r?\n/).filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    const removed = file.patch.split(/\r?\n/).filter((line) => line.startsWith('-') && !line.startsWith('---'))
    const versionLine = /^[+-]\s*"version"\s*:\s*"([^"]*)",?\s*$/
    if (added.length !== 1 || versionLine.exec(added[0])?.[1] !== version || removed.length !== 1 || !versionLine.test(removed[0])) {
      problems.push(`the release commit must change only the "version" field of package.json, to "${version}"`)
    }
  }
  return problems
}

/** Only a version-only release commit can be dropped without losing shipped changes. */
export function existingReleaseBase(tag, { sha, parents, files }) {
  return checkReleaseCommitShape({ tag, parents, files }).length === 0 ? parents[0] : sha
}

/**
 * Rewrites only the first top-level "version" value of package.json text, keeping its line endings and formatting.
 * Throws when there is no version line to change or the result is not the same JSON apart from the version.
 */
export function setPackageVersion(text, version) {
  const pattern = /^(\s*"version"\s*:\s*")([^"]*)(")/m
  const match = pattern.exec(text)
  if (!match) throw new Error('package.json has no "version" line')
  if (match[2] === version) throw new Error(`package.json already has version ${version}`)
  const next = text.slice(0, match.index) + match[1] + version + match[3] + text.slice(match.index + match[0].length)
  const before = JSON.parse(text)
  const after = JSON.parse(next)
  if (after.version !== version) throw new Error('The "version" line that changed is not the top-level version')
  if (JSON.stringify({ ...before, version }) !== JSON.stringify(after)) {
    throw new Error('Changing the version changed more of package.json than the version')
  }
  return next
}

// Which platform a release asset belongs to. Exact suffixes: a bare *.blockmap would also match Windows'
// Setup-x.exe.blockmap, which is in every draft before the macOS build starts.
const PLATFORM_RULES = {
  win: { metadata: 'latest.yml', sums: 'SHA256SUMS-win.txt', suffixes: ['.exe', '.exe.blockmap'] },
  mac: { metadata: 'latest-mac.yml', sums: 'SHA256SUMS-mac.txt', suffixes: ['.dmg', '.dmg.blockmap', '.zip', '.zip.blockmap'] },
  linux: { metadata: 'latest-linux.yml', sums: 'SHA256SUMS-linux.txt', suffixes: ['.AppImage', '.deb'] },
}
export const PLATFORMS = Object.keys(PLATFORM_RULES)

export function platformFiles(platform) {
  const rules = PLATFORM_RULES[platform]
  if (!rules) throw new Error(`Unknown platform ${platform}`)
  return { metadata: rules.metadata, sums: rules.sums }
}

/** 'win' | 'mac' | 'linux' | null. */
export function classifyAsset(name) {
  for (const [platform, rules] of Object.entries(PLATFORM_RULES)) {
    if (name === rules.metadata || name === rules.sums) return platform
  }
  for (const [platform, rules] of Object.entries(PLATFORM_RULES)) {
    if (rules.suffixes.some((suffix) => name.endsWith(suffix))) return platform
  }
  return null
}

/**
 * Where a platform stands in a release: 'empty' (none of its files: upload), 'complete' (exactly its expected files, all
 * fully uploaded: skip) or 'partial' (anything else, such as a missing installer or an upload GitHub left in its
 * `starter` state: a person repairs it, as the workflows never replace a release's files). `assets` are
 * [{ name, state }] as the API lists them; `expected` is the platform's list from expectedInventory.
 */
export function platformState(assets, platform, expected) {
  platformFiles(platform)
  const mine = assets.filter((asset) => classifyAsset(asset.name) === platform)
  if (mine.length === 0) return 'empty'
  const names = mine.map((asset) => asset.name)
  const complete =
    mine.length === expected.length &&
    expected.every((name) => names.includes(name)) &&
    mine.every((asset) => asset.state === 'uploaded')
  return complete ? 'complete' : 'partial'
}

/**
 * Tag names that only drafts use. A name a published release also uses is not in it, so a draft cannot make the order
 * check skip a published release that lost its tag.
 */
export function draftOnlyTags(releases) {
  const published = new Set(releases.filter((release) => !release.draft).map((release) => release.tag_name))
  return new Set(releases.filter((release) => release.draft && !published.has(release.tag_name)).map((release) => release.tag_name))
}

/**
 * The one release for a tag, or null. GitHub allows several releases (drafts) with the same tag; which of them a
 * check or `gh release edit` would act on is not defined, so that is refused.
 */
export function releaseForTag(releases, tag) {
  const matches = releases.filter((release) => release.tag_name === tag)
  if (matches.length > 1) {
    throw new Error(`${matches.length} releases use tag ${tag}; delete the extra drafts by hand so only one remains`)
  }
  return matches[0] ?? null
}

/** Parses the electron-builder update metadata (latest*.yml): { version, path, sha512, files: [{ url, sha512, size }] }. */
export function parseUpdateMetadata(text) {
  const result = { version: null, path: null, sha512: null, files: [] }
  let inFiles = false
  let current = null
  const unquote = (value) => value.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1')
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const top = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(raw)
    if (top) {
      inFiles = top[1] === 'files'
      current = null
      if (top[1] === 'version') result.version = unquote(top[2])
      else if (top[1] === 'path') result.path = unquote(top[2])
      else if (top[1] === 'sha512') result.sha512 = unquote(top[2])
      continue
    }
    if (!inFiles) continue
    const item = /^\s+-\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(raw)
    const field = /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(raw)
    if (item) {
      current = {}
      result.files.push(current)
    }
    const [, key, value] = item ?? field ?? []
    if (!key || !current) continue
    if (key === 'size') current.size = Number(unquote(value))
    else if (key === 'url' || key === 'sha512') current[key] = unquote(value)
  }
  return result
}

/** Parses a sha256sum-style file (`<hex>  <name>` or `<hex> *<name>`) into name -> lowercase hex. */
export function parseSha256Sums(text) {
  const sums = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim())
    if (!match) throw new Error(`Not a checksum line: ${line}`)
    if (sums.has(match[2])) throw new Error(`${match[2]} is listed twice`)
    sums.set(match[2], match[1].toLowerCase())
  }
  return sums
}

export function formatSha256Sums(entries) {
  return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, hex]) => `${hex}  ${name}\n`).join('')
}

// electron-builder's architecture names in Linux file names.
const LINUX_ARCH = {
  AppImage: { x64: 'x86_64', ia32: 'i386', arm64: 'arm64', armv7l: 'armv7l' },
  deb: { x64: 'amd64', ia32: 'i386', arm64: 'arm64', armv7l: 'armv7l' },
}
const NEEDS_BLOCKMAP = ['.exe', '.zip', '.dmg']

function targetsOf(config) {
  return (config?.target ?? []).map((entry) =>
    typeof entry === 'string' ? { target: entry, arch: ['x64'] } : { target: entry.target, arch: entry.arch ?? ['x64'] },
  )
}

function fill(pattern, values) {
  return pattern.replace(/\$\{(\w+)\}/g, (whole, key) => {
    if (!(key in values)) throw new Error(`Cannot expand ${whole} in artifact name ${pattern}`)
    return values[key]
  })
}

/**
 * Every file a complete release must have for each platform, from package.json's electron-builder config: the installers
 * of each configured target and architecture, their blockmaps, the update metadata and the checksum file.
 */
export function expectedInventory(version, build) {
  const inventory = { win: [], mac: [], linux: [] }
  for (const { target } of targetsOf(build?.win)) {
    if (target !== 'nsis') throw new Error(`Windows target ${target} is not known to the release check`)
    const pattern = build.nsis?.artifactName ?? build.win?.artifactName ?? build.artifactName
    if (!pattern) throw new Error('No artifactName for the Windows installer')
    inventory.win.push(fill(pattern, { version, ext: 'exe' }))
  }
  for (const { target, arch } of targetsOf(build?.mac)) {
    if (target !== 'dmg' && target !== 'zip') throw new Error(`macOS target ${target} is not known to the release check`)
    const pattern = build[target]?.artifactName ?? build.mac?.artifactName ?? build.artifactName
    for (const a of arch) inventory.mac.push(fill(pattern, { version, arch: a, ext: target }))
  }
  for (const { target, arch } of targetsOf(build?.linux)) {
    const names = LINUX_ARCH[target]
    if (!names) throw new Error(`Linux target ${target} is not known to the release check`)
    const pattern = build[target]?.artifactName ?? build.linux?.artifactName ?? build.artifactName
    const ext = target === 'AppImage' ? 'AppImage' : target
    for (const a of arch) inventory.linux.push(fill(pattern, { version, arch: names[a] ?? a, ext }))
  }
  for (const platform of PLATFORMS) {
    const files = inventory[platform]
    for (const name of [...files]) if (NEEDS_BLOCKMAP.some((ext) => name.endsWith(ext))) files.push(`${name}.blockmap`)
    const { metadata, sums } = platformFiles(platform)
    files.push(metadata, sums)
  }
  return inventory
}

/**
 * Checks that a release holds exactly one complete, consistent build per platform. `assets` are the release's assets as
 * the API lists them ({ name, size, state, digest: 'sha256:<hex>' }); `texts` maps the name of each update-metadata and checksum
 * file to its downloaded contents. Returns a list of problems.
 */
export function verifyReleaseAssets({ version, build, assets, texts }) {
  const problems = []
  const byName = new Map(assets.map((asset) => [asset.name, asset]))
  const inventory = expectedInventory(version, build)
  const listed = new Map()
  for (const platform of PLATFORMS) {
    const { metadata, sums } = platformFiles(platform)
    if (platformState(assets, platform, inventory[platform]) !== 'complete') {
      problems.push(`${platform}: expected exactly one fully uploaded set of files`)
    }
    for (const name of inventory[platform]) {
      if (!byName.has(name)) problems.push(`${platform}: ${name} is missing`)
    }
    if (!byName.has(metadata) || !byName.has(sums)) continue
    const metadataText = texts[metadata]
    const sumsText = texts[sums]
    if (typeof metadataText !== 'string' || typeof sumsText !== 'string') {
      problems.push(`${platform}: ${metadata} or ${sums} could not be read`)
      continue
    }
    const meta = parseUpdateMetadata(metadataText)
    if (meta.version !== version) problems.push(`${metadata} is for version ${meta.version}, not ${version}`)
    if (meta.files.length === 0) problems.push(`${metadata} lists no files`)
    for (const file of meta.files) {
      if (typeof file.url !== 'string' || !file.url) {
        problems.push(`${metadata} has a file entry without a url`)
        continue
      }
      const asset = byName.get(file.url)
      if (!asset) problems.push(`${metadata} names ${file.url}, which is not in the release`)
      else if (classifyAsset(file.url) !== platform) problems.push(`${metadata} names ${file.url}, which is not a ${platform} file`)
      else if (asset.size !== file.size) problems.push(`${file.url} is ${asset.size} bytes, but ${metadata} says ${file.size}`)
      if (NEEDS_BLOCKMAP.some((ext) => file.url.endsWith(ext)) && !byName.has(`${file.url}.blockmap`)) {
        problems.push(`${file.url}.blockmap is missing`)
      }
    }
    if (meta.path && !meta.files.some((file) => file.url === meta.path)) problems.push(`${metadata} path ${meta.path} is not in its files`)
    let sumsMap
    try {
      sumsMap = parseSha256Sums(sumsText)
    } catch (error) {
      problems.push(`${sums}: ${error.message}`)
      continue
    }
    for (const [name, hex] of sumsMap) {
      if (classifyAsset(name) !== platform || name === sums) problems.push(`${sums} lists ${name}, which is not a ${platform} file`)
      if (listed.has(name)) problems.push(`${name} is listed in both ${listed.get(name)} and ${sums}`)
      listed.set(name, sums)
      const asset = byName.get(name)
      if (!asset) {
        problems.push(`${sums} lists ${name}, which is not in the release`)
        continue
      }
      const digest = typeof asset.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(asset.digest)?.[1]?.toLowerCase() : null
      if (!digest) problems.push(`GitHub reports no sha256 digest for ${name}, so it cannot be checked`)
      else if (digest !== hex) problems.push(`${name} in the release is not the file ${sums} was made from`)
    }
  }
  for (const asset of assets) {
    const platform = classifyAsset(asset.name)
    if (!platform) problems.push(`${asset.name} belongs to no platform`)
    else if (asset.name !== platformFiles(platform).sums && !listed.has(asset.name)) {
      problems.push(`${asset.name} is not in ${platformFiles(platform).sums}`)
    }
  }
  return [...new Set(problems)]
}

/**
 * Whether publishing `tag` should make it Latest: only when it is higher than every other published stable release.
 * Always passed explicitly, because GitHub makes a newly published release Latest by default.
 */
export function shouldBeLatest(tag, publishedStableTags) {
  const others = publishedStableTags.filter((name) => name !== tag && isVersionTag(name))
  return others.every((name) => compareVersionTags(tag, name) > 0)
}

export function publishedStable(releases) {
  return releases.filter((release) => !release.draft && !release.prerelease && isVersionTag(release.tag_name)).map((release) => release.tag_name)
}

/**
 * The workflow run that belongs to a release tag: event and head commit must match; the newest by creation wins (a
 * person may have dispatched it again). Runs are `gh run list --json databaseId,event,headSha,createdAt,status,conclusion`.
 */
export function pickRun(runs, { event, headSha }) {
  return (
    runs
      .filter((run) => run.event === event && run.headSha === headSha)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null
  )
}

const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested'])
export function isActiveRun(run) {
  return ACTIVE.has(run.status)
}

/** A local recovery may tolerate a failed final publication, never a failed draft, order check or build. */
export function onlyFinalizeFailed(jobs, run) {
  if (!['failure', 'cancelled'].includes(run.conclusion) || jobs.length !== 4) return false
  if (jobs.some((job) => job.run_id !== run.databaseId || job.run_attempt !== run.attempt || job.status !== 'completed')) return false
  const conclusions = new Map(jobs.map((job) => [job.name, job.conclusion]))
  return ['order', 'build', 'publish'].every((name) => conclusions.get(name) === 'success') &&
    ['failure', 'cancelled'].includes(conclusions.get('finalize'))
}

/** Bind the final job to the exact tag and the run ID returned by its own dispatch. */
export function workflowRelease(env, head, pkg) {
  const tag = env.GITHUB_REF_NAME
  const commit = env.GITHUB_SHA
  const repo = env.GITHUB_REPOSITORY
  const event = env.GITHUB_EVENT_NAME
  const fromMain = event === 'workflow_dispatch' && env.GITHUB_ACTOR === 'github-actions[bot]' &&
    env.RELEASE_ON_MAIN === 'true' && env.RELEASE_COMMIT === commit
  if (
    env.GITHUB_ACTIONS !== 'true' || env.GITHUB_JOB !== 'finalize' || env.RELEASE_AUTO_PUBLISH !== 'true' ||
    (event !== 'push' && !fromMain) || env.GITHUB_REF_TYPE !== 'tag' || !isVersionTag(tag) ||
    env.GITHUB_REF !== `refs/tags/${tag}` || !/^[\w.-]+\/[\w.-]+$/.test(repo)
  ) throw new Error('Automatic publication requires an opted-in release tag')
  if (!/^[a-f0-9]{40}$/.test(commit) || head !== commit || `v${pkg.version}` !== tag) {
    throw new Error('Checkout, package version and pushed release tag must match')
  }
  const id = (name) => {
    if (!/^[1-9]\d*$/.test(env[name]) || !Number.isSafeInteger(Number(env[name]))) throw new Error(`Invalid ${name}`)
    return Number(env[name])
  }
  const workflow = { event, runId: id('GITHUB_RUN_ID'), attempt: id('GITHUB_RUN_ATTEMPT'), unixId: id('UNIX_RUN_ID') }
  return { repo, tag, commit, build: pkg.build, workflow }
}
