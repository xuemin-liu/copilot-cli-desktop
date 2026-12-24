import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  effectiveCopilotAutoUpdate,
  isCopilotUpdateChannel,
  matchPathRoot,
  parentDirectoryClamped,
  parseLinkTarget,
  readCopilotAutoUpdate,
  writeCopilotAutoUpdate,
} from './copilot-auto-update.js'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-auto-update-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function withTempSettings(run: (path: string) => Promise<void>): Promise<void> {
  await withTempDir(async (directory) => {
    await run(join(directory, 'nested', 'settings.json'))
  })
}

async function createSymlinkOrSkip(
  t: TestContext,
  target: string,
  linkPath: string,
  type: 'file' | 'dir' = 'file',
): Promise<boolean> {
  try {
    await symlink(target, linkPath, type)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'ENOTSUP')) {
      t.skip(`Symbolic links unavailable on this Windows host (${code})`)
      return false
    }
    throw error
  }
}

test('Copilot auto-update defaults to enabled on the stable channel', () => {
  assert.deepEqual(effectiveCopilotAutoUpdate({}), { enabled: true, channel: 'stable', error: null })
  assert.equal(isCopilotUpdateChannel('stable'), true)
  assert.equal(isCopilotUpdateChannel('prerelease'), true)
  assert.equal(isCopilotUpdateChannel('nightly'), false)
})

test('writeCopilotAutoUpdate preserves unknown and nested settings', async () => {
  await withTempSettings(async (path) => {
    await writeCopilotAutoUpdate(path, true, 'stable')
    const initial = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    initial.futureSetting = { keep: true }
    await writeFile(path, JSON.stringify(initial), 'utf8')

    await writeCopilotAutoUpdate(path, false, 'prerelease')
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
      futureSetting: { keep: true },
    })
    assert.deepEqual(await readCopilotAutoUpdate(path), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
  })
})

test('a malformed settings document is reported and never overwritten', async () => {
  await withTempSettings(async (path) => {
    await writeCopilotAutoUpdate(path, true, 'stable')
    await writeFile(path, '{broken', 'utf8')
    assert.match((await readCopilotAutoUpdate(path)).error ?? '', /JSON/)
    await assert.rejects(() => writeCopilotAutoUpdate(path, false, 'stable'), /JSON/)
    assert.equal(await readFile(path, 'utf8'), '{broken')
  })
})

test('writeCopilotAutoUpdate preserves a symlink to an existing settings file', async (t) => {
  await withTempDir(async (root) => {
    const dotfiles = join(root, 'dotfiles')
    const copilotDir = join(root, '.copilot')
    await mkdir(dotfiles, { recursive: true })
    await mkdir(copilotDir, { recursive: true })

    const target = join(dotfiles, 'settings.json')
    const link = join(copilotDir, 'settings.json')
    await writeFile(target, JSON.stringify({ theme: 'dark', nested: { keep: 1 } }, null, 2), 'utf8')
    if (!await createSymlinkOrSkip(t, target, link)) return

    await writeCopilotAutoUpdate(link, false, 'prerelease')

    assert.equal((await lstat(link)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), {
      theme: 'dark',
      nested: { keep: 1 },
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(link), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
  })
})

test('writeCopilotAutoUpdate follows relative and chained symlinks to an existing file', async (t) => {
  await withTempDir(async (root) => {
    const dotfiles = join(root, 'dotfiles')
    const links = join(root, 'links')
    const copilotDir = join(root, '.copilot')
    await mkdir(dotfiles, { recursive: true })
    await mkdir(links, { recursive: true })
    await mkdir(copilotDir, { recursive: true })

    const target = join(dotfiles, 'settings.json')
    const hop = join(links, 'copilot.json')
    const link = join(copilotDir, 'settings.json')
    await writeFile(target, JSON.stringify({ existing: true }), 'utf8')
    if (!await createSymlinkOrSkip(t, join('..', 'dotfiles', 'settings.json'), hop)) return
    if (!await createSymlinkOrSkip(t, join('..', 'links', 'copilot.json'), link)) return

    await writeCopilotAutoUpdate(link, false, 'stable')

    assert.equal((await lstat(link)).isSymbolicLink(), true)
    assert.equal((await lstat(hop)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), {
      existing: true,
      autoUpdate: false,
      autoUpdatesChannel: 'stable',
    })
  })
})

test('writeCopilotAutoUpdate creates the target for single and chained dangling symlinks', async (t) => {
  await withTempDir(async (root) => {
    const copilotDir = join(root, '.copilot')
    const hopDir = join(root, 'hops')
    await mkdir(copilotDir, { recursive: true })
    await mkdir(hopDir, { recursive: true })

    const singleLink = join(copilotDir, 'single.json')
    const singleTarget = join(root, 'dotfiles', 'single.json')
    if (!await createSymlinkOrSkip(t, singleTarget, singleLink)) return

    await writeCopilotAutoUpdate(singleLink, false, 'prerelease')
    assert.equal((await lstat(singleLink)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(singleTarget, 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(singleLink), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })

    const chainedLink = join(copilotDir, 'chained.json')
    const hopLink = join(hopDir, 'next.json')
    const chainedTarget = join(root, 'dotfiles', 'nested', 'chained.json')
    if (!await createSymlinkOrSkip(t, join('..', 'dotfiles', 'nested', 'chained.json'), hopLink)) return
    if (!await createSymlinkOrSkip(t, join('..', 'hops', 'next.json'), chainedLink)) return

    await writeCopilotAutoUpdate(chainedLink, true, 'prerelease')
    assert.equal((await lstat(chainedLink)).isSymbolicLink(), true)
    assert.equal((await lstat(hopLink)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(chainedTarget, 'utf8')), {
      autoUpdate: true,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(chainedLink), {
      enabled: true,
      channel: 'prerelease',
      error: null,
    })
  })
})

test('dangling relative symlink inside a symlinked parent resolves against the physical parent', async (t) => {
  await withTempDir(async (root) => {
    const realSub = join(root, 'real', 'sub')
    await mkdir(realSub, { recursive: true })
    const alias = join(root, 'alias')
    if (!await createSymlinkOrSkip(t, realSub, alias, 'dir')) return

    const lexicalSentinel = join(root, 'prefs.json')
    await writeFile(lexicalSentinel, JSON.stringify({ sentinel: true }), 'utf8')

    const link = join(alias, 'settings.json')
    if (!await createSymlinkOrSkip(t, join('..', 'prefs.json'), link)) return

    await writeCopilotAutoUpdate(link, false, 'prerelease')

    const physicalTarget = join(root, 'real', 'prefs.json')
    assert.equal((await lstat(link)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(physicalTarget, 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(link), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(lexicalSentinel, 'utf8')), { sentinel: true })
  })
})

test('dangling symlink with intermediate directory symlink and .. resolves physically on POSIX', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows collapses intermediate .. lexically before resolving symlinks')
    return
  }
  await withTempDir(async (root) => {
    const copilotDir = join(root, '.copilot')
    const realSub = join(root, 'dotfiles', 'sub')
    await mkdir(copilotDir, { recursive: true })
    await mkdir(realSub, { recursive: true })
    await symlink(realSub, join(copilotDir, 'via'), 'dir')

    const lexicalSentinel = join(copilotDir, 'prefs.json')
    await writeFile(lexicalSentinel, JSON.stringify({ sentinel: true }), 'utf8')

    const link = join(copilotDir, 'settings.json')
    await symlink('via/../prefs.json', link, 'file')

    await writeCopilotAutoUpdate(link, false, 'prerelease')

    const physicalTarget = join(root, 'dotfiles', 'prefs.json')
    assert.equal((await lstat(link)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(physicalTarget, 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(link), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(lexicalSentinel, 'utf8')), { sentinel: true })
  })
})

test('dangling symlinks with directory intent or traversal through missing dirs are rejected', async (t) => {
  await withTempDir(async (root) => {
    const cases: Array<[string, string, string[]]> = [
      ['trailing-sep.json', 'missing-dir/', ['EISDIR']],
      ['final-dot.json', 'missing-dir/.', ['EISDIR']],
      // On Windows, Win32 collapses missing-dir/.. to the existing parent directory,
      // causing realpath on the file symlink to reject with EPERM before dangling fallback.
      ['final-dotdot.json', 'missing-dir/..', process.platform === 'win32' ? ['EISDIR', 'EPERM'] : ['EISDIR']],
    ]
    if (process.platform !== 'win32') {
      cases.push(['missing-parent-dotdot.json', 'missing-dir/../prefs.json', ['ENOENT']])
    }

    for (const [name, target, expectedCodes] of cases) {
      const link = join(root, name)
      if (!await createSymlinkOrSkip(t, target, link)) return
      await assert.rejects(
        () => writeCopilotAutoUpdate(link, false, 'stable'),
        (error: NodeJS.ErrnoException) => expectedCodes.includes(error.code ?? ''),
      )
      assert.equal((await lstat(link)).isSymbolicLink(), true)
    }

    await assert.rejects(() => lstat(join(root, 'missing-dir')), { code: 'ENOENT' })
    await assert.rejects(() => lstat(join(root, 'prefs.json')), { code: 'ENOENT' })
  })
})

test('Windows dangling symlinks match native lexical .. collapse and junction parent traversal', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-specific symlink and junction traversal test')
    return
  }
  await withTempDir(async (root) => {
    // 1. Intermediate regular directory symlink followed by .. (relative and absolute).
    const copilotDir = join(root, '.copilot')
    const dotSub = join(root, 'dotfiles', 'sub')
    await mkdir(copilotDir, { recursive: true })
    await mkdir(dotSub, { recursive: true })
    if (!await createSymlinkOrSkip(t, dotSub, join(copilotDir, 'via'), 'dir')) return

    const physicalSentinel = join(root, 'dotfiles', 'prefs.json')
    await writeFile(physicalSentinel, JSON.stringify({ sentinel: true }), 'utf8')

    const relLink = join(copilotDir, 'settings.json')
    if (!await createSymlinkOrSkip(t, 'via\\..\\prefs.json', relLink, 'file')) return

    await writeCopilotAutoUpdate(relLink, false, 'prerelease')
    assert.equal((await lstat(relLink)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(join(copilotDir, 'prefs.json'), 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(relLink), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(physicalSentinel, 'utf8')), { sentinel: true })

    // Absolute target containing via\..\abs-prefs.json.
    const absLink = join(copilotDir, 'abs-settings.json')
    if (!await createSymlinkOrSkip(t, `${copilotDir}\\via\\..\\abs-prefs.json`, absLink, 'file')) return
    await writeCopilotAutoUpdate(absLink, false, 'stable')
    assert.deepEqual(await readCopilotAutoUpdate(absLink), {
      enabled: false,
      channel: 'stable',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(join(copilotDir, 'abs-prefs.json'), 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'stable',
    })

    // 2. Junction parent + relative .. resolves lexically across the junction.
    const realDeep = join(root, 'real', 'deep', 'sub')
    await mkdir(realDeep, { recursive: true })
    const juncParent = join(root, 'junc-parent')
    await symlink(join(root, 'real', 'deep'), juncParent, 'junction')
    const realSentinel = join(root, 'real', 'junc-prefs.json')
    await writeFile(realSentinel, JSON.stringify({ sentinel: 'real' }), 'utf8')

    const juncChildLink = join(juncParent, 'sub', 'settings.json')
    if (!await createSymlinkOrSkip(t, '..\\..\\junc-prefs.json', juncChildLink, 'file')) return

    await writeCopilotAutoUpdate(juncChildLink, false, 'prerelease')
    assert.equal((await lstat(juncChildLink)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(join(root, 'junc-prefs.json'), 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(juncChildLink), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(realSentinel, 'utf8')), { sentinel: 'real' })
  })
})

test('Windows dangling directory links (junction and dir symlink) are rejected without creating a file', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-specific directory reparse attribute check')
    return
  }
  await withTempDir(async (root) => {
    const missingForJunc = join(root, 'missing-junction-target')
    const juncLink = join(root, 'settings-junc.json')
    await symlink(missingForJunc, juncLink, 'junction')

    await assert.rejects(
      () => writeCopilotAutoUpdate(juncLink, false, 'prerelease'),
      (error: NodeJS.ErrnoException) => error.code === 'EISDIR',
    )
    assert.equal((await lstat(juncLink)).isSymbolicLink(), true)
    await assert.rejects(() => lstat(missingForJunc), { code: 'ENOENT' })

    const missingForDir = join(root, 'missing-dir-symlink-target')
    const dirLink = join(root, 'settings-dir.json')
    if (!await createSymlinkOrSkip(t, missingForDir, dirLink, 'dir')) return

    await assert.rejects(
      () => writeCopilotAutoUpdate(dirLink, false, 'prerelease'),
      (error: NodeJS.ErrnoException) => error.code === 'EISDIR',
    )
    assert.equal((await lstat(dirLink)).isSymbolicLink(), true)
    await assert.rejects(() => lstat(missingForDir), { code: 'ENOENT' })
  })
})

test('Windows extended-length UNC roots stay intact on root-relative targets and .. clamping', () => {
  const uncParent = '\\\\?\\UNC\\srv\\shr\\team\\copilot'
  assert.deepEqual(matchPathRoot(uncParent, true), {
    root: '\\\\?\\UNC\\srv\\shr\\',
    prefixLength: 16,
  })
  assert.deepEqual(parseLinkTarget('\\dotfiles\\settings.json', uncParent, true), {
    baseDir: '\\\\?\\UNC\\srv\\shr\\',
    segments: ['dotfiles', 'settings.json'],
    absolute: true,
  })
  assert.equal(parentDirectoryClamped('\\\\?\\UNC\\srv\\shr\\', true), '\\\\?\\UNC\\srv\\shr\\')
  assert.equal(parentDirectoryClamped('\\\\?\\UNC\\srv\\shr\\sub', true), '\\\\?\\UNC\\srv\\shr\\')
  assert.equal(parentDirectoryClamped('\\\\?\\UNC\\srv\\shr\\sub\\nested', true), '\\\\?\\UNC\\srv\\shr\\sub')
  assert.equal(parentDirectoryClamped('C:\\', true), 'C:\\')
  assert.equal(parentDirectoryClamped('C:\\sub', true), 'C:\\')
  assert.equal(parentDirectoryClamped('/', false), '/')
  assert.equal(parentDirectoryClamped('/sub', false), '/')
  assert.equal(parentDirectoryClamped('/a/b', false), '/a')
})

test('circular symlinks and chains deeper than 40 hops reject with ELOOP', async (t) => {
  await withTempDir(async (root) => {
    const linkA = join(root, 'a.json')
    const linkB = join(root, 'b.json')
    if (!await createSymlinkOrSkip(t, linkB, linkA)) return
    if (!await createSymlinkOrSkip(t, linkA, linkB)) return

    await assert.rejects(
      () => writeCopilotAutoUpdate(linkA, false, 'stable'),
      (error: NodeJS.ErrnoException) => error.code === 'ELOOP',
    )
    assert.equal((await lstat(linkA)).isSymbolicLink(), true)
    assert.equal((await lstat(linkB)).isSymbolicLink(), true)

    // Portable multi-hop dangling chain succeeds on all platforms (including macOS MAXSYMLINKS=32).
    const chain10 = join(root, 'chain10')
    await mkdir(chain10, { recursive: true })
    const target10 = join(chain10, 'final.json')
    for (let i = 10; i >= 1; i -= 1) {
      const next = i === 10 ? 'final.json' : `hop-${i + 1}.json`
      if (!await createSymlinkOrSkip(t, next, join(chain10, `hop-${i}.json`))) return
    }
    await writeCopilotAutoUpdate(join(chain10, 'hop-1.json'), false, 'prerelease')
    assert.deepEqual(JSON.parse(await readFile(target10, 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(join(chain10, 'hop-1.json')), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })

    // 40-hop boundary: succeeds when native traversal reaches ENOENT (Linux/Windows),
    // and safely propagates ELOOP when the OS enforces a lower ceiling (e.g. macOS MAXSYMLINKS=32).
    const chain40 = join(root, 'chain40')
    await mkdir(chain40, { recursive: true })
    const target40 = join(chain40, 'final.json')
    for (let i = 40; i >= 1; i -= 1) {
      const next = i === 40 ? 'final.json' : `hop-${i + 1}.json`
      if (!await createSymlinkOrSkip(t, next, join(chain40, `hop-${i}.json`))) return
    }
    const hop40 = join(chain40, 'hop-1.json')
    const native40Code = await realpath(hop40).then(() => 'OK', (error: NodeJS.ErrnoException) => error.code)
    assert.ok(native40Code === 'ENOENT' || native40Code === 'ELOOP', `Unexpected native realpath code: ${native40Code}`)
    if (native40Code === 'ENOENT') {
      await writeCopilotAutoUpdate(hop40, false, 'prerelease')
      assert.deepEqual(JSON.parse(await readFile(target40, 'utf8')), {
        autoUpdate: false,
        autoUpdatesChannel: 'prerelease',
      })
      assert.deepEqual(await readCopilotAutoUpdate(hop40), {
        enabled: false,
        channel: 'prerelease',
        error: null,
      })
    } else {
      await assert.rejects(
        () => writeCopilotAutoUpdate(hop40, false, 'prerelease'),
        (error: NodeJS.ErrnoException) => error.code === 'ELOOP',
      )
      await assert.rejects(() => lstat(target40), { code: 'ENOENT' })
    }

    // 41 chained dangling hops reject with ELOOP without creating final.json.
    const chain41 = join(root, 'chain41')
    await mkdir(chain41, { recursive: true })
    for (let i = 41; i >= 1; i -= 1) {
      const next = i === 41 ? 'final.json' : `hop-${i + 1}.json`
      if (!await createSymlinkOrSkip(t, next, join(chain41, `hop-${i}.json`))) return
    }
    await assert.rejects(
      () => writeCopilotAutoUpdate(join(chain41, 'hop-1.json'), false, 'prerelease'),
      (error: NodeJS.ErrnoException) => error.code === 'ELOOP',
    )
    await assert.rejects(() => lstat(join(chain41, 'final.json')), { code: 'ENOENT' })
  })
})

test('directory links reject writes to a directory target and preserve linked parent directories', async () => {
  await withTempDir(async (root) => {
    const existingDir = join(root, 'some-dir')
    await mkdir(existingDir, { recursive: true })
    const dirLink = join(root, 'settings-as-dir.json')
    await symlink(existingDir, dirLink, DIR_LINK_TYPE)

    await assert.rejects(
      () => writeCopilotAutoUpdate(dirLink, false, 'stable'),
      (error: NodeJS.ErrnoException) => error.code === 'EISDIR',
    )
    assert.equal((await lstat(dirLink)).isSymbolicLink(), true)

    const dotfilesCopilot = join(root, 'dotfiles-copilot')
    await mkdir(dotfilesCopilot, { recursive: true })
    const linkedCopilot = join(root, '.copilot')
    await symlink(dotfilesCopilot, linkedCopilot, DIR_LINK_TYPE)

    const settingsPath = join(linkedCopilot, 'settings.json')
    // Missing settings.json inside linked parent directory.
    await writeCopilotAutoUpdate(settingsPath, false, 'prerelease')
    assert.equal((await lstat(linkedCopilot)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(join(dotfilesCopilot, 'settings.json'), 'utf8')), {
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })

    // Existing settings.json inside linked parent directory.
    await writeCopilotAutoUpdate(settingsPath, true, 'stable')
    assert.equal((await lstat(linkedCopilot)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(join(dotfilesCopilot, 'settings.json'), 'utf8')), {
      autoUpdate: true,
      autoUpdatesChannel: 'stable',
    })
  })
})

test('Linux non-UTF-8 symlink targets never corrupt U+FFFD sibling paths', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-specific raw-byte filename test')
    return
  }
  await withTempDir(async (root) => {
    const rawDir = Buffer.concat([Buffer.from(`${root}/`), Buffer.from('café', 'latin1')])
    const replacementDir = join(root, 'caf\uFFFD')
    await mkdir(rawDir, { recursive: true })
    await mkdir(replacementDir, { recursive: true })

    const rawSettings = Buffer.concat([rawDir, Buffer.from('/settings.json')])
    const replacementSettings = join(replacementDir, 'settings.json')
    await writeFile(rawSettings, JSON.stringify({ keep: 42 }), 'utf8')
    await writeFile(replacementSettings, JSON.stringify({ sentinel: true }), 'utf8')

    // 1. Linked parent dir to non-UTF-8 dir with regular settings.json updates the intended file.
    const linkedParent = join(root, '.copilot')
    await symlink(rawDir, linkedParent, 'dir')
    const settingsThroughParent = join(linkedParent, 'settings.json')
    await writeCopilotAutoUpdate(settingsThroughParent, false, 'prerelease')
    assert.equal((await lstat(linkedParent)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(rawSettings, 'utf8')), {
      keep: 42,
      autoUpdate: false,
      autoUpdatesChannel: 'prerelease',
    })
    assert.deepEqual(await readCopilotAutoUpdate(settingsThroughParent), {
      enabled: false,
      channel: 'prerelease',
      error: null,
    })
    assert.deepEqual(JSON.parse(await readFile(replacementSettings, 'utf8')), { sentinel: true })

    // 2. Direct file symlink to an existing non-UTF-8 path rejects with EINVAL and preserves the sibling.
    const existingFileLink = join(root, 'existing-raw-link.json')
    await symlink(rawSettings, existingFileLink, 'file')
    await assert.rejects(
      () => writeCopilotAutoUpdate(existingFileLink, true, 'stable'),
      (error: NodeJS.ErrnoException) => error.code === 'EINVAL',
    )
    assert.equal((await lstat(existingFileLink)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await readFile(replacementSettings, 'utf8')), { sentinel: true })

    // 3. Dangling file symlink to a non-UTF-8 path rejects with EINVAL without creating a U+FFFD file.
    const danglingRawTarget = Buffer.concat([rawDir, Buffer.from('/dangling.json')])
    const danglingFileLink = join(root, 'dangling-raw-link.json')
    await symlink(danglingRawTarget, danglingFileLink, 'file')
    await assert.rejects(
      () => writeCopilotAutoUpdate(danglingFileLink, false, 'prerelease'),
      (error: NodeJS.ErrnoException) => error.code === 'EINVAL',
    )
    assert.equal((await lstat(danglingFileLink)).isSymbolicLink(), true)
    await assert.rejects(() => lstat(join(replacementDir, 'dangling.json')), { code: 'ENOENT' })
  })
})
