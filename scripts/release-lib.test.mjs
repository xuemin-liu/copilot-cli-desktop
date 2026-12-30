import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isAncestorOrEqual as gitAncestor, localReleaseBase, publishRelease, releaseMain } from './release.mjs'
import { test } from 'node:test'
import {
  checkReleaseCommitShape,
  checkReleaseOrder,
  classifyAsset,
  compareVersionTags,
  draftOnlyTags,
  existingReleaseBase,
  expectedInventory,
  formatSha256Sums,
  highestVersionTag,
  nextVersionTag,
  onlyFinalizeFailed,
  overtakingTag,
  parseLsRemoteTags,
  parseSha256Sums,
  parseUpdateMetadata,
  pickRun,
  platformState,
  publishedStable,
  releaseForTag,
  setPackageVersion,
  shouldBeLatest,
  verifyReleaseAssets,
  workflowRelease,
} from './release-lib.mjs'

const build = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).build

// The assets of the real v0.1.197 release.
const V = '0.1.197'
const realAssets = [
  ['Copilot-CLI-Desktop-0.1.197-amd64.deb', 108271540, '247e900156bacf4fd3442188c1de3820c25a60889cae4db334f53ed4377542dc'],
  ['Copilot-CLI-Desktop-0.1.197-arm64.dmg', 130671863, 'a1dd11bec9ce12f9c891e7b91f58e2fb3ade3efb461d720b7f8de9740af03122'],
  ['Copilot-CLI-Desktop-0.1.197-arm64.dmg.blockmap', 136588, 'da48bdcf506176223196ab25a4933d0d0fd3489118a5a05e4e6ae62464544eb3'],
  ['Copilot-CLI-Desktop-0.1.197-arm64.zip', 126905918, '2b50cf77132da287e6b4ef95cb5544f45966570abf9f8e5e15288a2afa40d2ac'],
  ['Copilot-CLI-Desktop-0.1.197-arm64.zip.blockmap', 133946, '46bb6cc127633fe201dc676473a0a656d20dce3c38d9cecafc817cf826df558a'],
  ['Copilot-CLI-Desktop-0.1.197-x64.dmg', 134734848, 'bbf0627aa709e0e1215e5d16d3c5a17266a0ca22f37e3fe72d2e5b2b4cb52c7b'],
  ['Copilot-CLI-Desktop-0.1.197-x64.dmg.blockmap', 142144, 'f4b6a6386ef21eebdcfaa29c00f9dc8ac1cf4b23aade3dbd65188cdb3976e740'],
  ['Copilot-CLI-Desktop-0.1.197-x64.zip', 130956612, 'be9599437947677670e3a0ea0b36c7a4e9700525c3d7aba20795ccb6f3affda3'],
  ['Copilot-CLI-Desktop-0.1.197-x64.zip.blockmap', 137699, '8fc602e1ca922e84a9ff926bbd0b7a7eb479e88e323baebda02f751ef367be6d'],
  ['Copilot-CLI-Desktop-0.1.197-x86_64.AppImage', 136169056, '99320d09c11d75c7fa5571ffcf6a184c8e75e8f2d9db080d612e0a5e35b79eb4'],
  ['Copilot-CLI-Desktop-Setup-0.1.197.exe', 131067170, 'e42e53e624587eed363d6b5f47cd7cebb88c1a58940003f1c51023d07b4bd41e'],
  ['Copilot-CLI-Desktop-Setup-0.1.197.exe.blockmap', 136347, 'fb57aae89e0f2502c84f09100b162b008587423d889df5ab044b86c838907008'],
  ['latest-linux.yml', 578, '017021f20e6c0c3d485a481bf8a1952c14802bd4bb9ef32d509c9074b9b9bb37'],
  ['latest-mac.yml', 871, 'eb616513ad5dcc7255625158cb7a85e3fb29ea8a26d7797f8c031ea633d8e47f'],
  ['latest.yml', 373, '6282900a130ecbb74ff63db33e2edf25d2a1971c6e02544149efb5476137bc21'],
]

const yml = {
  'latest.yml': `version: 0.1.197
files:
  - url: Copilot-CLI-Desktop-Setup-0.1.197.exe
    sha512: q/5xml+wNEgGYNAjP2BfXAXTszwo1EGkjmWu8w3F1yU+SgHF80no8swsei03MC0DeoxZdeh2RIu1R6Ar5i4CAw==
    size: 131067170
path: Copilot-CLI-Desktop-Setup-0.1.197.exe
sha512: q/5xml+wNEgGYNAjP2BfXAXTszwo1EGkjmWu8w3F1yU+SgHF80no8swsei03MC0DeoxZdeh2RIu1R6Ar5i4CAw==
releaseDate: '2026-12-11T16:08:59.449Z'
`,
  'latest-mac.yml': `version: 0.1.197
files:
  - url: Copilot-CLI-Desktop-0.1.197-x64.zip
    sha512: BQNxGgxb5h0DuWslqLXjal9Yl/XQ5GAqHR4KWuYaS4oRbQX1XKUFcv8n/yQEmVHNspu33wgutFG33hl3Is/s9A==
    size: 130956612
  - url: Copilot-CLI-Desktop-0.1.197-arm64.zip
    sha512: q1SgaHkIzfNWiYgZmID+rkjNUYU9lvirL9Ygm/GiMr1O7PA8hoyTMRS71YIiNgf1oo25/1R0zxrF0Ze7WPZP5A==
    size: 126905918
  - url: Copilot-CLI-Desktop-0.1.197-x64.dmg
    sha512: P2hWGnhjHY0u+aYRiqhOcISiP466wVQFbmAzXhCyM9YM7B7ufsT5rY2bnVoqvD1Fh1Bh3UD/YoxBg3RZD7F4XA==
    size: 134734848
  - url: Copilot-CLI-Desktop-0.1.197-arm64.dmg
    sha512: +iyHVX51mcV046VFJNRncXhOO5gAq7JtIX7VQ1keeAvdvMwzuXV/nfi/LRMHCPHhqeqzWC/FUAyiJPWHfTitQw==
    size: 130671863
path: Copilot-CLI-Desktop-0.1.197-x64.zip
sha512: BQNxGgxb5h0DuWslqLXjal9Yl/XQ5GAqHR4KWuYaS4oRbQX1XKUFcv8n/yQEmVHNspu33wgutFG33hl3Is/s9A==
releaseDate: '2026-12-11T16:24:57.097Z'
`,
  'latest-linux.yml': `version: 0.1.197
files:
  - url: Copilot-CLI-Desktop-0.1.197-x86_64.AppImage
    sha512: 1PNBfFwB+LrEVFgkjBncW1my2RYz7bZkWfXQeNjNkqiENMvR49eAFsNGMiazGER7+SPYmbJVEk8w2mJ/QBVqDg==
    size: 136169056
    blockMapSize: 145012
  - url: Copilot-CLI-Desktop-0.1.197-amd64.deb
    sha512: Hg4fW6YMZf/KS2T9u/8Z/Kz1JHUFdAe9alJC7GOUeXLcK+noBQKcepQ148Z2NwiEAVNlf1XCoiw4/YGVv4letw==
    size: 108271540
path: Copilot-CLI-Desktop-0.1.197-x86_64.AppImage
sha512: 1PNBfFwB+LrEVFgkjBncW1my2RYz7bZkWfXQeNjNkqiENMvR49eAFsNGMiazGER7+SPYmbJVEk8w2mJ/QBVqDg==
releaseDate: '2026-12-11T16:22:33.524Z'
`,
}

/** A complete release in the new layout: the real v0.1.197 files plus a checksum file per platform. */
function completeRelease({ drop = [], tamper = {} } = {}) {
  const files = realAssets.filter(([name]) => !drop.includes(name))
  const assets = files.map(([name, size, hex]) => ({ name, size, digest: `sha256:${tamper[name] ?? hex}` }))
  const texts = { ...yml }
  for (const platform of ['win', 'mac', 'linux']) {
    const sums = `SHA256SUMS-${platform}.txt`
    const text = formatSha256Sums(files.filter(([name]) => classifyAsset(name) === platform).map(([name, , hex]) => [name, hex]))
    texts[sums] = text
    assets.push({ name: sums, size: text.length, digest: `sha256:${'0'.repeat(64)}` })
  }
  return { assets: assets.map((asset, i) => ({ ...asset, id: i + 1, state: 'uploaded' })), texts }
}

test('release tags sort by semver, not by text', () => {
  assert.ok(compareVersionTags('v0.1.99', 'v0.1.100') < 0)
  assert.equal(highestVersionTag(['v0.1.99', 'v0.1.100', 'v0.1.98', 'v0.2.0-rc.1', 'nightly']), 'v0.1.100')
  assert.equal(nextVersionTag(['v0.1.197', 'v0.1.198', 'v0.1.99']), 'v0.1.199')
  assert.equal(nextVersionTag(['v0.1.198'], '0.2.0'), 'v0.2.0')
  assert.throws(() => nextVersionTag(['v0.1.198'], '0.1.198'), /not higher/)
  assert.throws(() => nextVersionTag(['v0.1.198'], 'v0.1'), /must look like/)
})

test('ls-remote tags peel annotated tags to their commit', () => {
  const tags = parseLsRemoteTags(
    [
      `${'a'.repeat(40)}\trefs/tags/v0.1.164`,
      `${'b'.repeat(40)}\trefs/tags/v0.1.164^{}`,
      `${'c'.repeat(40)}\trefs/tags/v0.1.198`,
    ].join('\n'),
  )
  assert.equal(tags.get('v0.1.164'), 'b'.repeat(40))
  assert.equal(tags.get('v0.1.198'), 'c'.repeat(40))
})

// History for the order rule: main is m1 <- m2 <- m3; "side" is a commit that never reached main.
const parentsOf = { m1: [], m2: ['m1'], m3: ['m2'], side: ['m1'] }
const isAncestorOrEqual = async (a, b) => {
  const seen = [b]
  while (seen.length) {
    const c = seen.pop()
    if (c === a) return true
    seen.push(...(parentsOf[c] ?? []))
  }
  return false
}
const order = (tag, tagBase, bases, drafts = []) =>
  checkReleaseOrder({
    tag,
    tagBase,
    mainSha: 'm3',
    releaseTags: Object.keys(bases),
    baseOf: async (name) => bases[name],
    isAncestorOrEqual,
    isDraft: (name) => drafts.includes(name),
  })

test('the order rule accepts a newer base and an equal base', async () => {
  assert.deepEqual(await order('v0.1.199', 'm3', { 'v0.1.198': 'm2' }), [])
  assert.deepEqual(await order('v0.1.199', 'm2', { 'v0.1.198': 'm2' }), [])
  assert.deepEqual(await order('v0.1.1', 'm1', {}), [])
})

test('the order rule refuses a base older than the newest release (a release would lose changes)', async () => {
  const problems = await order('v0.1.199', 'm1', { 'v0.1.198': 'm2', 'v0.1.197': 'm1' })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /does not contain the base of the published release v0\.1\.198/)
})

// The commit CI tested, the live main tip, each tag's base, and which tags have a published release or only a draft.
const overtaken = (testedSha, bases, { published = [], drafts = [], mainSha = 'm3', ancestor = isAncestorOrEqual } = {}) =>
  overtakingTag({
    testedSha,
    mainSha,
    tags: Object.keys(bases),
    releases: [...published.map((tag_name) => ({ tag_name, draft: false })), ...drafts.map((tag_name) => ({ tag_name, draft: true }))],
    baseOf: async (name) => bases[name] ?? null,
    isAncestorOrEqual: ancestor,
  })

test('a tested commit can be released while main is still there or has moved on, but not once it left main', async () => {
  const last = { bases: { 'v0.1.198': 'm1' }, options: { published: ['v0.1.198'] } }
  assert.equal(await overtaken('m3', last.bases, last.options), null)
  assert.equal(await overtaken('m2', last.bases, last.options), null)
  assert.equal(await overtaken('m1', last.bases, last.options), null, 'the same commit is not overtaken; tagging it again is refused elsewhere')
  await assert.rejects(overtaken('side', last.bases, last.options), /side is no longer on main/)
})

test('an urgent release stops an older daily one, also before it has a draft', async () => {
  const bases = { 'v0.1.199': 'm3', 'v0.1.198': 'm1' }
  assert.equal(await overtaken('m2', bases, { published: ['v0.1.199', 'v0.1.198'] }), 'v0.1.199')
  assert.equal(await overtaken('m2', bases, { published: ['v0.1.198'], drafts: ['v0.1.199'] }), 'v0.1.199')
  assert.equal(await overtaken('m2', bases, { published: ['v0.1.198'] }), 'v0.1.199')
  // Without the check the older commit gets the higher number, and the order rule accepts it while no draft exists.
  assert.equal(nextVersionTag(Object.keys(bases)), 'v0.1.200')
  assert.deepEqual(await order('v0.1.200', 'm2', { 'v0.1.198': 'm1' }), [])
  // Another unfinished tag in between does not hide it, and tags below the newest published release are not looked at.
  assert.equal(await overtaken('m2', { 'v0.1.200': 'm1', ...bases }, { published: ['v0.1.198'] }), 'v0.1.199')
  assert.equal(await overtaken('m2', { 'v0.1.200': 'm1', ...bases }, { published: ['v0.1.200'] }), null)
})

test('a release built off main does not count as overtaking, so the order rule still reports it', async () => {
  assert.equal(await overtaken('m1', { 'v0.1.199': 'side' }, { published: ['v0.1.199'] }), null)
  assert.match((await order('v0.1.200', 'm1', { 'v0.1.199': 'side' })).join(), /which is not on main/)
})

test('a failed history check fails the release instead of counting as a no', async (t) => {
  await assert.rejects(overtaken('m2', { 'v0.1.199': 'm3' }, { ancestor: async () => { throw new Error('bad object') } }), /bad object/)
  const root = mkdtempSync(join(tmpdir(), 'release-ancestor-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '--quiet')
  const commit = () => { git('commit', '--quiet', '--allow-empty', '-m', 'c'); return git('rev-parse', 'HEAD') }
  const first = commit()
  const second = commit()
  assert.equal(await gitAncestor(first, second, root), true)
  assert.equal(await gitAncestor(second, second, root), true)
  assert.equal(await gitAncestor(second, first, root), false)
  await assert.rejects(gitAncestor(first, 'd'.repeat(40), root), /merge-base --is-ancestor/)
})

test('the order rule refuses a tag lower than an existing release, but ignores its own release (reruns)', async () => {
  assert.match((await order('v0.1.198', 'm3', { 'v0.1.199': 'm2' })).join(), /higher release already exists \(v0\.1\.199\)/)
  assert.deepEqual(await order('v0.1.199', 'm3', { 'v0.1.199': 'm3', 'v0.1.198': 'm2' }), [])
})

test('a draft without a tag reserves its number but is skipped for the base check', async () => {
  // v0.1.199 is a hand-made draft whose tag does not exist yet; v0.1.200 is checked against v0.1.198.
  assert.deepEqual(await order('v0.1.200', 'm3', { 'v0.1.199': null, 'v0.1.198': 'm2' }, ['v0.1.199']), [])
  assert.match((await order('v0.1.200', 'm1', { 'v0.1.199': null, 'v0.1.198': 'm2' }, ['v0.1.199'])).join(), /published release v0\.1\.198/)
  // A published release whose tag is gone fails closed.
  const missing = (await order('v0.1.200', 'm3', { 'v0.1.199': null, 'v0.1.198': 'm2' })).join()
  assert.match(missing, /published release v0\.1\.199 has no tag/)
  assert.match(missing, /Restore tag v0\.1\.199 at its original release commit/)
})

test('a tagged draft from an old commit cannot hide the newest published release', async () => {
  // v0.1.198 (published) is from m3; v0.1.199 is a draft from m1; v0.1.200 from m2 must not pass.
  const problems = await order('v0.1.200', 'm2', { 'v0.1.199': 'm1', 'v0.1.198': 'm3', 'v0.1.197': 'm1' }, ['v0.1.199'])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /published release v0\.1\.198 \(m3\)/)
  // A tagged draft newer than its base is checked too, and the walk stops at the published release.
  assert.match((await order('v0.1.200', 'm2', { 'v0.1.199': 'm3', 'v0.1.198': 'm1' }, ['v0.1.199'])).join(), /the draft release v0\.1\.199/)
  assert.deepEqual(await order('v0.1.200', 'm3', { 'v0.1.199': 'm2', 'v0.1.198': 'm1', 'v0.1.197': 'side' }, ['v0.1.199']), [])
})

test('a draft built off main is named as the thing to resolve', async () => {
  // v0.1.200 (draft, m2) and v0.1.198 (published, m1) are fine; v0.1.199 is a draft from a side branch.
  const problems = await order('v0.1.201', 'm3', { 'v0.1.200': 'm2', 'v0.1.199': 'side', 'v0.1.198': 'm1' }, ['v0.1.200', 'v0.1.199'])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /draft release v0\.1\.199 was built from side, which is not on main.*Delete that draft/)
})

test('a name a published release also uses is not draft-only, so the published release is still checked', async () => {
  const releases = [
    { tag_name: 'v0.1.199', draft: false },
    { tag_name: 'v0.1.199', draft: true },
    { tag_name: 'v0.1.200', draft: true },
    { tag_name: 'v0.1.198', draft: false },
  ]
  assert.deepEqual([...draftOnlyTags(releases)], ['v0.1.200'])
  // With v0.1.199 published (its tag lost) and also drafted, v0.1.201 fails closed rather than skipping it.
  const problems = await order('v0.1.201', 'm3', { 'v0.1.199': null, 'v0.1.198': 'm2' }, [...draftOnlyTags(releases)])
  assert.match(problems.join(), /published release v0\.1\.199 has no tag/)
})

test('the order rule refuses a base that is not on main', async () => {
  assert.match((await order('v0.1.199', 'side', { 'v0.1.198': 'm1' })).join(), /is not on main/)
})

test('the order rule only counts release tags, so a stray tag or a tag without a release cannot block', async () => {
  // v0.1.200 is a tag nobody released; it is not passed as a release, so v0.1.199 is judged against v0.1.198 only.
  assert.deepEqual(await order('v0.1.199', 'm3', { 'v0.1.198': 'm2', 'nightly': 'side' }), [])
})

const versionPatch = (from, to) => `--- a/package.json\n+++ b/package.json\n@@ -1,4 +1,4 @@\n-  "version": "${from}",\n+  "version": "${to}",\n`

test('an off-main published release needs a merge even when cutting from current main', async () => {
  const problems = await order('v0.1.201', 'm3', { 'v0.1.200': 'm3', 'v0.1.199': 'side' }, ['v0.1.200'])
  assert.equal(problems.length, 1)
  assert.match(problems[0], /published release v0\.1\.199 was built from side, which is not on main.*Merge its source into main/)
  assert.doesNotMatch(problems[0], /delete/i)
})

test('a manual tag at m3 prevents shipping from m2 unless m3 is just the release version bump', async () => {
  const tag = 'v0.1.200'
  const file = { filename: 'package.json', status: 'modified', additions: 1, deletions: 1, patch: versionPatch('0.1.199', '0.1.200') }
  const base = (files, parents = ['m2']) => existingReleaseBase(tag, { sha: 'm3', parents, files })
  const manual = base([{ filename: 'src/app.ts', additions: 1, deletions: 0 }])
  assert.match((await order('v0.1.201', 'm2', { [tag]: manual })).join(), /published release v0\.1\.200 \(m3\)/)
  assert.deepEqual(await order('v0.1.201', 'm2', { [tag]: base([file]) }), [])
  assert.equal(base([file], ['m2', 'side']), 'm3')
  assert.equal(base([{ ...file, status: 'renamed' }]), 'm3')
  assert.equal(base([{ ...file, patch: undefined }]), 'm3')
  assert.equal(base([]), 'm3')
})

test('the release CLI still runs through a linked checkout', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const link = join(root, 'checkout')
  symlinkSync(join(import.meta.dirname, '..'), link, 'junction')
  const usage = execFileSync(process.execPath, [join(link, 'scripts', 'release.mjs'), '--help'], { encoding: 'utf8' })
  assert.match(usage, /pnpm release tag/)
})

test('local release bases distinguish version bumps from source commits despite git diff settings', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-base-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'color.ui', 'always')
  git('config', 'diff.external', 'false')
  const commit = (version) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version }, null, 2))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--no-gpg-sign', '-qm', version)
    return git('rev-parse', 'HEAD')
  }
  const first = commit('0.1.199')
  const bump = commit('0.1.200')
  writeFileSync(join(root, 'app.js'), '42')
  const source = commit('0.1.201')
  assert.equal(await localReleaseBase('v0.1.199', first, root), first)
  assert.equal(await localReleaseBase('v0.1.200', bump, root), first)
  assert.equal(await localReleaseBase('v0.1.201', bump, root), bump)
  assert.equal(await localReleaseBase('v0.1.201', source, root), source)
})

test('a release commit changes only the package version, to the tag', () => {
  const file = { filename: 'package.json', additions: 1, deletions: 1, patch: versionPatch('0.1.174', '0.1.199') }
  assert.deepEqual(checkReleaseCommitShape({ tag: 'v0.1.199', parents: ['p'], files: [file] }), [])
  assert.match(checkReleaseCommitShape({ tag: 'v0.1.200', parents: ['p'], files: [file] }).join(), /to "0\.1\.200"/)
  assert.match(checkReleaseCommitShape({ tag: 'v0.1.199', parents: ['p', 'q'], files: [file] }).join(), /exactly one parent/)
  assert.match(
    checkReleaseCommitShape({ tag: 'v0.1.199', parents: ['p'], files: [file, { filename: 'src/x.ts', additions: 1, deletions: 0 }] }).join(),
    /only package\.json, not package\.json, src\/x\.ts/,
  )
  const other = { filename: 'package.json', additions: 1, deletions: 1, patch: '-  "name": "a",\n+  "name": "b",\n' }
  assert.match(checkReleaseCommitShape({ tag: 'v0.1.199', parents: ['p'], files: [other] }).join(), /only the "version" field/)
  // GitHub omits the patch of some diffs: that fails closed.
  const noPatch = { filename: 'package.json', additions: 1, deletions: 1, patch: null }
  assert.match(checkReleaseCommitShape({ tag: 'v0.1.199', parents: ['p'], files: [noPatch] }).join(), /could not be read/)
})

test('a tag named by more than one release is refused; one or none is returned', () => {
  const releases = [{ tag_name: 'v0.1.198' }, { tag_name: 'v0.1.199' }, { tag_name: 'v0.1.199' }]
  assert.throws(() => releaseForTag(releases, 'v0.1.199'), /2 releases use tag v0\.1\.199/)
  assert.equal(releaseForTag(releases, 'v0.1.198').tag_name, 'v0.1.198')
  assert.equal(releaseForTag(releases, 'v0.1.200'), null)
})

test('setPackageVersion changes only the version line and keeps CRLF line endings', () => {
  const text = '{\r\n  "name": "x",\r\n  "version": "0.1.174",\r\n  "dependencies": { "a": "1.0.0" }\r\n}\r\n'
  const next = setPackageVersion(text, '0.1.199')
  assert.equal(next, text.replace('0.1.174', '0.1.199'))
  assert.throws(() => setPackageVersion(text, '0.1.174'), /already has/)
  assert.throws(() => setPackageVersion('{ "name": "x" }', '1.0.0'), /no "version"/)
})

test('assets are classified by exact suffix, so the Windows blockmap is not a macOS file', () => {
  assert.equal(classifyAsset('Copilot-CLI-Desktop-Setup-0.1.197.exe.blockmap'), 'win')
  assert.equal(classifyAsset('Copilot-CLI-Desktop-0.1.197-arm64.zip.blockmap'), 'mac')
  assert.equal(classifyAsset('Copilot-CLI-Desktop-0.1.197-amd64.deb'), 'linux')
  assert.equal(classifyAsset('SHA256SUMS-mac.txt'), 'mac')
  assert.equal(classifyAsset('notes.txt'), null)
  for (const [name] of realAssets) assert.notEqual(classifyAsset(name), null, name)
})

const uploaded = (names) => names.map((name) => ({ name, state: 'uploaded' }))
const inventory197 = expectedInventory(V, build)
const state = (names, platform) => platformState(uploaded(names), platform, inventory197[platform])

test('platform state: a Windows-only draft is empty for macOS and Linux', () => {
  const windowsOnly = ['Copilot-CLI-Desktop-Setup-0.1.197.exe', 'Copilot-CLI-Desktop-Setup-0.1.197.exe.blockmap', 'latest.yml', 'SHA256SUMS-win.txt']
  assert.equal(state(windowsOnly, 'mac'), 'empty')
  assert.equal(state(windowsOnly, 'linux'), 'empty')
  assert.equal(state(windowsOnly, 'win'), 'complete')
})

test('platform state: only the full expected set, fully uploaded, is complete', () => {
  assert.equal(state(inventory197.mac, 'mac'), 'complete')
  assert.equal(state(['SHA256SUMS-mac.txt'], 'mac'), 'partial')
  assert.equal(state(['latest-linux.yml', 'Copilot-CLI-Desktop-0.1.197-amd64.deb'], 'linux'), 'partial')
  assert.equal(state(['Copilot-CLI-Desktop-0.1.197-x64.dmg'], 'mac'), 'partial')
  // The two markers alone are not enough: an installer is missing.
  assert.equal(state(['latest-mac.yml', 'SHA256SUMS-mac.txt'], 'mac'), 'partial')
  assert.equal(state(inventory197.mac.filter((name) => !name.includes('-arm64.dmg')), 'mac'), 'partial')
  // An extra file of the platform is not a clean set either.
  assert.equal(state([...inventory197.linux, 'Copilot-CLI-Desktop-0.1.197-arm64.deb'], 'linux'), 'partial')
  // An upload GitHub never finished stays in its starter state.
  const assets = uploaded(inventory197.linux)
  assets[0].state = 'starter'
  assert.equal(platformState(assets, 'linux', inventory197.linux), 'partial')
})

test('update metadata parses like electron-builder writes it', () => {
  const meta = parseUpdateMetadata(yml['latest-linux.yml'])
  assert.equal(meta.version, '0.1.197')
  assert.equal(meta.path, 'Copilot-CLI-Desktop-0.1.197-x86_64.AppImage')
  assert.deepEqual(
    meta.files.map((file) => [file.url, file.size]),
    [
      ['Copilot-CLI-Desktop-0.1.197-x86_64.AppImage', 136169056],
      ['Copilot-CLI-Desktop-0.1.197-amd64.deb', 108271540],
    ],
  )
  assert.equal(parseUpdateMetadata(yml['latest-mac.yml']).files.length, 4)
})

test('checksum files round-trip and reject malformed lines and duplicates', () => {
  const text = formatSha256Sums([['b', 'B'.repeat(64)], ['a', 'a'.repeat(64)]])
  assert.equal(text, `${'a'.repeat(64)}  a\n${'B'.repeat(64)}  b\n`)
  assert.equal(parseSha256Sums(text).get('b'), 'b'.repeat(64))
  assert.throws(() => parseSha256Sums('nope  a\n'), /Not a checksum line/)
  assert.throws(() => parseSha256Sums(`${'a'.repeat(64)}  a\n${'a'.repeat(64)}  a\n`), /listed twice/)
})

test('the expected inventory comes from package.json and matches the real v0.1.197 files', () => {
  const inventory = expectedInventory(V, build)
  const all = [...inventory.win, ...inventory.mac, ...inventory.linux].filter((name) => !name.startsWith('SHA256SUMS-'))
  assert.deepEqual(all.sort(), realAssets.map(([name]) => name).sort())
})

test('a complete release with matching digests passes', () => {
  assert.deepEqual(verifyReleaseAssets({ version: V, build, ...completeRelease() }), [])
})

test('a file whose digest differs from its checksum fails, even at the same size', () => {
  const { assets, texts } = completeRelease({ tamper: { 'Copilot-CLI-Desktop-0.1.197-x86_64.AppImage': 'f'.repeat(64) } })
  assert.match(verifyReleaseAssets({ version: V, build, assets, texts }).join('\n'), /x86_64\.AppImage in the release is not the file SHA256SUMS-linux\.txt was made from/)
})

test('a missing or empty digest fails closed', () => {
  const { assets, texts } = completeRelease()
  assets.find((asset) => asset.name === 'latest.yml').digest = null
  assert.match(verifyReleaseAssets({ version: V, build, assets, texts }).join('\n'), /no sha256 digest for latest\.yml/)
})

test('missing blockmaps fail', () => {
  const problems = verifyReleaseAssets({
    version: V,
    build,
    ...completeRelease({ drop: ['Copilot-CLI-Desktop-Setup-0.1.197.exe.blockmap', 'Copilot-CLI-Desktop-0.1.197-arm64.zip.blockmap'] }),
  }).join('\n')
  assert.match(problems, /Setup-0\.1\.197\.exe\.blockmap is missing/)
  assert.match(problems, /arm64\.zip\.blockmap is missing/)
})

test('metadata for another version fails', () => {
  const { assets, texts } = completeRelease()
  texts['latest-mac.yml'] = texts['latest-mac.yml'].replace('version: 0.1.197', 'version: 0.1.196')
  assert.match(verifyReleaseAssets({ version: V, build, assets, texts }).join('\n'), /latest-mac\.yml is for version 0\.1\.196/)
})

test('a self-consistent build missing an architecture fails against package.json', () => {
  const arm64 = realAssets.map(([name]) => name).filter((name) => name.includes('-arm64.'))
  const { assets, texts } = completeRelease({ drop: arm64 })
  texts['latest-mac.yml'] = texts['latest-mac.yml']
    .split(/(?=  - url: )/)
    .filter((part) => !part.includes('-arm64.'))
    .join('')
    .replace(/releaseDate.*\n?$/, "releaseDate: 'x'\n")
  const problems = verifyReleaseAssets({ version: V, build, assets, texts }).join('\n')
  assert.match(problems, /mac: Copilot-CLI-Desktop-0\.1\.197-arm64\.dmg is missing/)
  assert.match(problems, /mac: Copilot-CLI-Desktop-0\.1\.197-arm64\.zip is missing/)
})

test('a release without checksum files (made by the old workflows) fails', () => {
  const assets = realAssets.map(([name, size, hex]) => ({ name, size, digest: `sha256:${hex}` }))
  const problems = verifyReleaseAssets({ version: V, build, assets, texts: { ...yml } }).join('\n')
  assert.match(problems, /SHA256SUMS-win\.txt is missing/)
  assert.match(problems, /latest\.yml is not in SHA256SUMS-win\.txt/)
})

test('a metadata entry without a url is reported, not thrown', () => {
  const { assets, texts } = completeRelease()
  texts['latest.yml'] = texts['latest.yml'].replace('  - url: Copilot-CLI-Desktop-Setup-0.1.197.exe\n', '  - name: x\n')
  assert.match(verifyReleaseAssets({ version: V, build, assets, texts }).join('\n'), /latest\.yml has a file entry without a url/)
})

test('an asset of no platform fails', () => {
  const { assets, texts } = completeRelease()
  assets.push({ name: 'stray.txt', size: 1, digest: `sha256:${'1'.repeat(64)}` })
  assert.match(verifyReleaseAssets({ version: V, build, assets, texts }).join('\n'), /stray\.txt belongs to no platform/)
})

test('Latest is set only for the highest published release, and always explicitly', () => {
  assert.equal(shouldBeLatest('v0.1.199', ['v0.1.197', 'v0.1.198']), true)
  assert.equal(shouldBeLatest('v0.1.198', ['v0.1.197', 'v0.1.199']), false)
  assert.equal(shouldBeLatest('v0.1.199', ['v0.1.199', 'v0.1.100']), true)
})

test('the comparison tag for release notes skips drafts, preview builds and non-version tags', () => {
  const releases = [
    { tag_name: 'v0.1.9' }, { tag_name: 'v0.1.11', draft: true }, { tag_name: 'v2.0.0', prerelease: true },
    { tag_name: 'v0.1.10' }, { tag_name: 'nightly' },
  ]
  assert.equal(highestVersionTag(publishedStable(releases)), 'v0.1.10')
  assert.equal(highestVersionTag(publishedStable([])), null)
})

test('the run for a tag matches event and commit, newest first', () => {
  const runs = [
    { databaseId: 1, event: 'workflow_dispatch', headSha: 'abc', createdAt: '2026-12-10T10:00:00Z', status: 'completed' },
    { databaseId: 2, event: 'workflow_dispatch', headSha: 'abc', createdAt: '2026-12-10T11:00:00Z', status: 'completed' },
    { databaseId: 3, event: 'release', headSha: 'abc', createdAt: '2026-12-10T12:00:00Z', status: 'completed' },
    { databaseId: 4, event: 'workflow_dispatch', headSha: 'other', createdAt: '2026-12-10T13:00:00Z', status: 'completed' },
  ]
  assert.equal(pickRun(runs, { event: 'workflow_dispatch', headSha: 'abc' }).databaseId, 2)
  assert.equal(pickRun(runs, { event: 'push', headSha: 'abc' }), null)
})

const pushed = {
  GITHUB_ACTIONS: 'true', GITHUB_JOB: 'finalize', RELEASE_AUTO_PUBLISH: 'true', GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: 'owner/name', GITHUB_REF_TYPE: 'tag', GITHUB_REF: `refs/tags/v${V}`, GITHUB_REF_NAME: `v${V}`,
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '101', GITHUB_RUN_ATTEMPT: '2', UNIX_RUN_ID: '202',
}
const workflowContext = (changes = {}) => workflowRelease({ ...pushed, ...changes }, pushed.GITHUB_SHA, { version: V, build })

test('a daily or requested CI run releases only the tested commit and resumes an interrupted tag without a second dispatch', async () => {
  const env = { ...pushed, GITHUB_EVENT_NAME: 'schedule', GITHUB_JOB: 'release-main', GITHUB_REF: 'refs/heads/main', GITHUB_REF_TYPE: 'branch' }
  const head = env.GITHUB_SHA
  const target = { repo: env.GITHUB_REPOSITORY, tag: 'v1.2.3', commit: 'c'.repeat(40) }
  const cut = async options => { assert.deepEqual(options, { testedSha: head }); return target }
  const runs = []
  const calls = []
  const send = async (args, options) => {
    calls.push(args)
    assert.equal(options.attempts, 1)
    return '12345\n'
  }
  const start = (changes = {}, tag = cut) => releaseMain({ ...env, ...changes }, head, tag, async () => runs, send)
  for (const changes of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_EVENT_NAME: 'pull_request', RELEASE_DISPATCH: 'true' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_EVENT_NAME: 'workflow_dispatch', RELEASE_DISPATCH: 'false' }, { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_SHA: target.commit }, { GITHUB_JOB: 'test' }, { GITHUB_ACTIONS: '' }]) {
    await assert.rejects(start(changes), /daily or requested CI run/)
  }
  await start({}, async () => undefined)
  await start({ GITHUB_EVENT_NAME: 'workflow_dispatch', RELEASE_DISPATCH: 'true' }, async () => undefined)
  assert.equal(calls.length, 0)
  runs.push({ event: 'workflow_dispatch', actor: 'person', headSha: target.commit })
  await start()
  assert.ok(calls[0].includes('repos/owner/name/actions/workflows/release.yml/dispatches'))
  assert.ok(calls[0].includes('ref=v1.2.3'))
  assert.ok(calls[0].includes('inputs[release_commit]=' + target.commit))
  runs.push({ event: 'workflow_dispatch', actor: 'github-actions[bot]', headSha: target.commit })
  await start()
  assert.equal(calls.length, 1)
})

test('the final job can only target the checked-out, opted-in version tag push and its dispatch', () => {
  assert.deepEqual(workflowContext().workflow, { event: 'push', runId: 101, attempt: 2, unixId: 202 })
  for (const changes of [
    { GITHUB_ACTIONS: '' }, { GITHUB_JOB: 'build' }, { RELEASE_AUTO_PUBLISH: '' }, { RELEASE_AUTO_PUBLISH: 'false' },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_REF_TYPE: 'branch' },
    { GITHUB_REF: 'refs/heads/main' }, { GITHUB_SHA: 'b'.repeat(40) }, { GITHUB_REPOSITORY: '' },
    { GITHUB_REF_NAME: 'v0.1.198', GITHUB_REF: 'refs/tags/v0.1.198' }, { GITHUB_RUN_ATTEMPT: '0' },
    { GITHUB_RUN_ID: '1.2' }, { UNIX_RUN_ID: 'null' }, { UNIX_RUN_ID: '' }, { UNIX_RUN_ID: '99999999999999999' },
  ]) assert.throws(() => workflowContext(changes), undefined, JSON.stringify(changes))
})

test('a main CI release must match the bot, opted-in tag, commit and actual originating workflow', async () => {
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_ACTOR: 'github-actions[bot]',
    RELEASE_COMMIT: pushed.GITHUB_SHA, RELEASE_ON_MAIN: 'true' }
  for (const invalid of [{ GITHUB_ACTOR: 'person' }, { RELEASE_COMMIT: 'f'.repeat(40) }, { RELEASE_ON_MAIN: '' }]) {
    assert.throws(() => workflowContext({ ...dispatch, ...invalid }))
  }
  const f = publication()
  f.context.workflow = workflowContext(dispatch).workflow
  await assert.rejects(f.run(), /originating/)
  f.push.event = 'workflow_dispatch'
  await assert.rejects(f.run(), /originating/)
  f.push.actor = 'github-actions[bot]'
  await f.run()
  assert.equal(f.writes.length, 1)
})

function publication() {
  const context = workflowContext()
  const { assets, texts } = completeRelease()
  const release = { id: 77, tag_name: context.tag, draft: true, prerelease: false, assets }
  const push = { databaseId: 101, attempt: 2, event: 'push', headSha: context.commit, status: 'in_progress' }
  const child = {
    databaseId: 202, attempt: 1, event: 'workflow_dispatch', headSha: context.commit, status: 'completed', conclusion: 'success',
  }
  const runs = { 'release.yml': [push], 'release-unix.yml': [child] }
  const jobs = ['order', 'build', 'publish', 'finalize'].map((name) => ({
    name, run_id: 101, run_attempt: 2, status: 'completed', conclusion: name === 'finalize' ? 'failure' : 'success',
  }))
  const writes = []
  let now = 0
  const api = {
    now: () => now,
    sleep: async (ms) => { now += ms },
    listReleases: async () => [structuredClone(release)],
    tagCommit: async () => context.commit,
    listRuns: async (repo, workflow, tag) => {
      assert.equal(repo, context.repo)
      assert.equal(tag, context.tag)
      return structuredClone(runs[workflow])
    },
    ghJson: async (args) => {
      assert.match(args[1], /actions\/runs\/101\/jobs\?filter=latest/)
      return { jobs }
    },
    gh: async (args, options) => {
      if (args[1].startsWith('repos/owner/name/releases/assets/')) {
        const asset = assets.find((a) => a.id === Number(args[1].split('/').pop()))
        return texts[asset.name]
      }
      if (args[1] === 'repos/owner/name/releases/latest') return context.tag
      writes.push({ args, attempts: options?.attempts })
      release.draft = false
      return JSON.stringify(release)
    },
  }
  return { api, context, release, push, child, runs, jobs, writes, run: () => publishRelease(context, api) }
}

test('wait for the exact dispatch to appear and succeed before publishing the verified release ID once', async () => {
  const { api, runs, child, writes, run } = publication()
  const unix = runs['release-unix.yml']
  unix[0] = { ...child, databaseId: 303 }
  let polls = 0
  api.sleep = async () => {
    assert.equal(writes.length, 0)
    if (++polls === 1) unix.push({ ...child, status: 'queued', conclusion: null })
    else if (polls === 2) unix[1] = child
    else assert.fail('extra wait')
  }
  await run()
  assert.equal(polls, 2)
  assert.deepEqual(writes, [{
    args: [
      'api', '--method', 'PATCH', 'repos/owner/name/releases/77', '-f', `tag_name=v${V}`,
      '-F', 'draft=false', '-f', 'make_latest=true', '--jq', '{id, tag_name, draft, prerelease}',
    ],
    attempts: 1,
  }])
  await run()
  assert.equal(writes.length, 1)
})

// Each list poll observes a synthetic minute. The final pre-publication check lists again without sleeping.
function pollingUnix(listing) {
  const fixture = publication()
  const { api, child, writes } = fixture
  const list = api.listRuns
  api.listRuns = async (...args) => {
    const runs = await list(...args)
    if (args[1] !== 'release-unix.yml') return runs
    const minute = api.now() / 60_000
    assert.ok(minute <= 180, 'exceeded the overall deadline')
    assert.equal(writes.length, 0)
    const run = listing(minute, { ...child, status: 'in_progress', conclusion: null }, child)
    return run ? [run] : []
  }
  return fixture
}

test('an observed Unix dispatch can return after a listing gap and publish exactly once', async (t) => {
  const log = t.mock.method(console, 'log', () => {})
  for (const [firstSeen, lastSeen, returns, completes] of [[0, 10, 12, 12], [9, 9, 19, 20]]) {
    const f = pollingUnix((minute, active, complete) => {
      if (minute < firstSeen || (minute > lastSeen && minute < returns)) return null
      return { ...(minute < completes ? active : complete), url: 'https://example.org/runs/202' }
    })
    log.mock.resetCalls()
    await f.run()
    assert.equal(f.api.now(), completes * 60_000)
    assert.equal(f.writes.length, 1)
    assert.equal(f.writes[0].attempts, 1)
    assert.ok(f.writes[0].args.includes('repos/owner/name/releases/77'))
    const messages = log.mock.calls.map(call => call.arguments[0])
    assert.equal(messages.filter(m => /missing from/.test(m) && m.includes('/runs/202')).length, 1)
    assert.equal(messages.filter(m => /reappeared/.test(m) && m.includes('/runs/202')).length, 1)
  }
})

async function rejectsAt(f, minute, message) {
  await assert.rejects(f.run(), message)
  assert.equal(f.api.now(), minute * 60_000)
  assert.equal(f.writes.length, 0)
}

test('Unix polling bounds discovery, loss of the exact run and repeated gaps separately', async () => {
  await rejectsAt(pollingUnix(() => null), 10, /appeared/)
  const replaced = pollingUnix((minute, active, complete) =>
    minute <= 11 ? active : { ...complete, databaseId: 303 })
  await rejectsAt(replaced, 21, /run 202.*disappeared.*in_progress/)
  const gaps = pollingUnix((minute, active) =>
    minute <= 165 || minute === 170 || minute === 175 ? { ...active, url: 'https://example.org/runs/202' } : null)
  await rejectsAt(gaps, 180, /still missing.*in_progress.*\/runs\/202/)
})

test('manual publication keeps its single discovery window even after seeing a Unix run', async () => {
  const f = pollingUnix((minute, active) => minute < 10 ? active : null)
  delete f.context.workflow
  Object.assign(f.push, { status: 'completed', conclusion: 'success' })
  await rejectsAt(f, 10, /appeared/)
})

test('a returning Unix run must still match, succeed and survive the final check', async () => {
  for (const [change, error] of [
    [{ event: 'push' }, /Wrong event or commit/],
    [{ headSha: 'wrong' }, /Wrong event or commit/],
    [{ status: 'unknown' }, /Unexpected status/],
    [{ conclusion: 'failure' }, /ended failure/],
  ]) {
    const f = pollingUnix((minute, active, complete) => {
      if (minute <= 10) return active
      return minute === 11 ? null : { ...complete, ...change }
    })
    await rejectsAt(f, 12, error)
  }
  let verified = false
  const missingAtRecheck = pollingUnix((minute, active, complete) => {
    if (minute <= 10) return active
    if (minute === 11 || verified) return null
    verified = true
    return complete
  })
  await rejectsAt(missingAtRecheck, 12, /verified release-unix.yml run .* changed/)
})

test('an unexpected publication response fails without a second write or changing Latest', async () => {
  const { api, run, writes } = publication()
  const perform = api.gh
  api.gh = async (args, options) => {
    const result = await perform(args, options)
    return args[2] === 'PATCH' ? JSON.stringify({ ...JSON.parse(result), tag_name: 'untagged' }) : result
  }
  await assert.rejects(run(), /did not confirm publication/)
  assert.equal(writes.length, 1)
})

test('failed or mismatched runs, stale tags and incomplete or changing releases leave drafts untouched', async () => {
  for (const [change, error] of [
    [(f) => { f.child.databaseId++ }, /appeared/],
    [(f) => { f.child.headSha = 'wrong' }, /Wrong event or commit/],
    [(f) => { f.child.event = 'release' }, /Wrong event or commit/],
    [(f) => { f.child.conclusion = 'failure' }, /ended failure/],
    [(f) => { f.child.status = 'queued' }, /still queued/],
    [(f) => { f.push.databaseId++ }, /originating/],
    [(f) => { f.push.attempt++ }, /originating/],
    [(f) => { f.push.event = 'workflow_dispatch' }, /originating/],
    [(f) => { f.push.headSha = 'wrong' }, /originating/],
    [(f) => { f.push.status = 'completed' }, /originating/],
    [(f) => { f.runs['release.yml'].push({ ...f.push, databaseId: 303 }) }, /Another build/],
    [(f) => { f.runs['release-unix.yml'].push({ ...f.child, databaseId: 304, status: 'pending' }) }, /Another build/],
    [(f) => { f.api.tagCommit = async () => 'moved' }, /tag .* moved/],
    [(f) => { f.release.assets.pop() }, /missing/],
    [(f) => { f.release.assets[0].state = 'starter' }, /fully uploaded/],
    [(f) => { f.release.assets[0].digest = 'sha256:' + '0'.repeat(64) }, /not the file/],
    [(f) => { f.release.prerelease = true }, /Unexpected draft/],
    [(f) => { f.api.tagCommit = async () => { await f.api.sleep(180 * 60000); return f.context.commit } }, /deadline/],
    [(f) => {
      const list = f.api.listReleases
      f.api.listReleases = async () => { f.release.id++; return list() }
    }, /replaced/],
    [(f) => {
      const list = f.api.listRuns
      f.api.listRuns = async (...args) => { const result = await list(...args); f.child.attempt++; return result }
    }, /run for .* changed/],
  ]) {
    const f = publication()
    change(f)
    await assert.rejects(f.run(), error)
    assert.equal(f.writes.length, 0)
  }
})

test('only a failed final job permits manual recovery of a failed push', async (t) => {
  const { context, run, jobs, push, writes } = publication()
  push.status = 'completed'
  push.conclusion = 'failure'
  assert.equal(onlyFinalizeFailed(jobs, push), true)
  for (const changed of [
    jobs.slice(1), [...jobs, jobs[0]], jobs.map((j) => ({ ...j, run_attempt: 1 })),
    jobs.map((j) => ({ ...j, run_id: 99 })), jobs.map((j) => ({ ...j, status: 'in_progress' })),
    jobs.map((j) => ({ ...j, conclusion: 'success' })),
    ...[0, 1, 2].map((i) => jobs.with(i, { ...jobs[i], conclusion: 'failure' })),
  ]) assert.equal(onlyFinalizeFailed(changed, push), false)
  delete context.workflow
  context.commonDir = mkdtempSync(join(tmpdir(), 'release-manual-'))
  t.after(() => rmSync(context.commonDir, { recursive: true, force: true }))
  jobs[2].conclusion = 'failure'
  await assert.rejects(run(), /ended failure/)
  assert.equal(writes.length, 0)
  jobs[2].conclusion = 'success'
  context.notesFile = 'release notes.md'
  await run()
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].args.slice(-2), ['-F', 'body=@release notes.md'])
})

test('finishing an older draft preserves a newer stable release as Latest', async () => {
  const { api, run, writes } = publication()
  const list = api.listReleases
  const read = api.gh
  const newer = { id: 88, tag_name: 'v0.1.198', draft: false, prerelease: false }
  api.listReleases = async () => [...await list(), newer]
  api.gh = async (args, options) => args[1] === 'repos/owner/name/releases/latest' ? newer.tag_name : read(args, options)
  await run()
  assert.equal(writes.length, 1)
  assert.ok(writes[0].args.includes('make_latest=false'))
})

test('a local publisher waiting on the tag push verifies a concurrent publication without editing it', async (t) => {
  const { api, context, release, push, run, writes } = publication()
  delete context.workflow
  context.commonDir = mkdtempSync(join(tmpdir(), 'release-concurrent-'))
  t.after(() => rmSync(context.commonDir, { recursive: true, force: true }))
  api.sleep = async () => {
    push.status = 'completed'
    push.conclusion = 'success'
    release.draft = false
  }
  await run()
  assert.equal(release.draft, false)
  assert.equal(writes.length, 0)
  release.assets.pop()
  await assert.rejects(run(), /missing/)
  assert.equal(writes.length, 0)
})
