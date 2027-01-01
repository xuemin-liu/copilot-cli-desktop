import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { extractFile, listPackage } from '@electron/asar'
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import { checkMacPty, macBundles } from './mac-pty-audit.js'

function defaultRoots(): string[] {
  if (process.platform === 'win32') return ['release/win-unpacked']
  if (process.platform === 'linux') return ['release/linux-unpacked']
  return macBundles(JSON.parse(readFileSync('package.json', 'utf8')).build)
}

const roots = process.argv[2] ? [process.argv[2]] : defaultRoots()
for (const root of roots) {
  const app = resolve(root)
  if (!app.endsWith('.app')) continue
  checkMacPty(app)
  console.log('Packaged macOS terminal helpers verified in ' + (process.argv[2] ? 'the supplied app' : basename(dirname(app))))
}

// Keep the existing host runtime checks on the primary package.
const unpackedRoot = resolve(roots[0]!)
const macApp = unpackedRoot.endsWith('.app')
const resourcesRoot = macApp ? join(unpackedRoot, 'Contents', 'Resources') : join(unpackedRoot, 'resources')
const asarPath = join(resourcesRoot, 'app.asar')
const unpackedAsarRoot = join(resourcesRoot, 'app.asar.unpacked')

const prTools = ['delivery-timing.mjs', 'local-check.mjs', 'local-check-queue.mjs', 'local-review.mjs', 'local-review-snapshot.mjs',
  'pr-forge.mjs', 'pr-seat-receipt.mjs', 'pr-poll.mjs', 'pr-revision.mjs', 'pr-approve.mjs', 'pr-verify.mjs']
const skills = ['fix-pr', 'review-pr', 'review-and-fix-pr', 'review-meeting', 'review-and-fix-local', 'host-meeting', 'co-work', 'deliver-pr', 'work-issue', 'report-desktop-issue', 'create-desktop-skill-pack']
for (const file of [...prTools, ...skills.map(name => `skills/${name}/SKILL.md`)]) {
  if (!existsSync(join(resourcesRoot, 'pr-workflows', file))) throw new Error('Packaged workflow resource missing: ' + file)
}

if (!existsSync(asarPath)) throw new Error(`Packaged application archive is missing: ${asarPath}`)
if (!existsSync(unpackedAsarRoot)) throw new Error(`Native-module unpack directory is missing: ${unpackedAsarRoot}`)
if (!existsSync(join(unpackedAsarRoot, 'build', 'icon.png'))) {
  throw new Error('Packaged application is missing unpacked build/icon.png for native About dialogs')
}

function findFiles(root: string, predicate: (path: string) => boolean): string[] {
  const found: string[] = []
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else if (predicate(path)) found.push(path)
    }
  }
  return found
}

const nativeAddons = findFiles(unpackedAsarRoot, (path) => path.toLowerCase().endsWith('.node'))
if (nativeAddons.length === 0) {
  throw new Error('The packaged application has no unpacked native node-pty addon')
}
if (!nativeAddons.some((path) => /node-pty/i.test(path))) {
  throw new Error('The packaged native addons do not include node-pty')
}
// Without these two, Claude Code tabs quietly go back to the console built into Windows and report no status.
const windowsConsole = ['conpty.dll', 'OpenConsole.exe'].map((file) => `node-pty/prebuilds/win32-${process.arch}/conpty/${file}`)
if (process.platform === 'win32' && windowsConsole.some((file) => findFiles(unpackedAsarRoot, (path) => path.replaceAll('\\', '/').endsWith(file)).length !== 1)) {
  throw new Error('The packaged node-pty does not include its console for Windows')
}
// Desktop control's workers load koffi, whose addon for this platform comes from its @koromix package.
const koffiAddon = `koffi-${process.platform}-${process.arch}`
if (!nativeAddons.some((path) => path.replaceAll('\\', '/').includes(`@koromix/${koffiAddon}/`))) {
  throw new Error(`The packaged native addons do not include koffi (${koffiAddon})`)
}

/** The Electron binary: the `.exe` on Windows, `Contents/MacOS/<name>` on macOS, the executable file named for the app on Linux. */
function applicationExecutables(): string[] {
  if (macApp) return readdirSync(join(unpackedRoot, 'Contents', 'MacOS')).map((entry) => join(unpackedRoot, 'Contents', 'MacOS', entry))
  if (process.platform === 'win32') return readdirSync(unpackedRoot).filter((entry) => entry.toLowerCase().endsWith('.exe')).map((entry) => join(unpackedRoot, entry))
  return readdirSync(unpackedRoot).map((entry) => join(unpackedRoot, entry))
    .filter((path) => basename(path) === 'copilot-cli-desktop' && statSync(path).isFile() && (statSync(path).mode & 0o111) !== 0)
}
const executables = applicationExecutables()
if (executables.length === 0) throw new Error(`No application executable was found in ${unpackedRoot}`)

const archiveEntries = listPackage(asarPath, { isPack: false })
for (const name of ['background-exec-host', 'background-exec-worker', 'background-exec-git', 'git-process', 'piped-process', 'piped-process-host', 'windows-pty', 'windows-pty-host']) {
  if (!archiveEntries.some(entry => entry.replaceAll('\\', '/') === `/dist/src/main/${name}.js`)) {
    throw new Error('Packaged application is missing ' + name)
  }
}
if (process.platform === 'linux') {
  for (const name of ['display.py', 'desktop.py']) {
    if (!archiveEntries.some(entry => entry === `/dist/src/main/linux-gui/${name}`)) {
      throw new Error('Packaged application is missing the Linux display helper ' + name)
    }
  }
}
for (const name of ['wsl-worker', 'wsl-tool-helper']) {
  if (!archiveEntries.some(entry => entry.replaceAll('\\', '/') === `/dist/src/main/${name}.bundle.mjs`)) {
    throw new Error('Packaged application is missing ' + name)
  }
}
// Every window loads one of these. Each is bundled from src/preload/ and src/bridge/, whose unbundled output stays out.
for (const name of ['preload', 'settings-preload']) {
  if (!archiveEntries.some(entry => entry.replaceAll('\\', '/') === `/dist/src/preload/${name}.cjs`)) {
    throw new Error('Packaged application is missing the preload script ' + name)
  }
}
const unbundled = archiveEntries.map(entry => entry.replaceAll('\\', '/')).filter(entry => /^\/dist\/src\/bridge\/./.test(entry) || (/^\/dist\/src\/preload\/./.test(entry) && !entry.endsWith('.cjs')))
if (unbundled.length > 0) throw new Error(`Packaged archive contains unbundled preload files: ${unbundled.join(', ')}`)
// The app loads one styles.css, which the build puts together from src/renderer/styles/. The parts stay out, and a
// styles.css that still names a part would leave the rules of that part out of the app without any error.
const styleParts = archiveEntries.map(entry => entry.replaceAll('\\', '/')).filter(entry => /^\/dist\/src\/renderer\/styles(?:\/|$)/.test(entry))
if (styleParts.length > 0) throw new Error(`Packaged archive contains the parts of styles.css: ${styleParts.join(', ')}`)
if (!archiveEntries.some(entry => entry.replaceAll('\\', '/') === '/dist/src/renderer/styles.css')) {
  throw new Error('Packaged application is missing styles.css')
}
if (/@import[^;\n]*\/styles\//.test(extractFile(asarPath, join('dist', 'src', 'renderer', 'styles.css')).toString('utf8'))) {
  throw new Error('Packaged styles.css names a part of src/renderer/styles/ instead of holding its rules')
}
if (!archiveEntries.some(entry => entry.replaceAll('\\', '/').endsWith('/@xterm/headless/lib-headless/xterm-headless.js'))) {
  throw new Error('Packaged application is missing the main process terminal parser')
}
const forbiddenEntries = archiveEntries.filter((entry) => /(?:\.test\.js|\.suite\.(?:js|d\.ts)|\.map)$|[\\/]fixtures[\\/]|^[\\/]dist[\\/]scripts[\\/]/i.test(entry))
if (forbiddenEntries.length > 0) throw new Error(`Packaged archive contains development-only files: ${forbiddenEntries.join(', ')}`)

const applicationExecutable = executables[0]!
const fuses = await getCurrentFuseWire(applicationExecutable)
const expectedFuses = new Map([
  [FuseV1Options.RunAsNode, FuseState.DISABLE],
  [FuseV1Options.EnableCookieEncryption, FuseState.ENABLE],
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.DISABLE],
  [FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE],
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.ENABLE],
  [FuseV1Options.OnlyLoadAppFromAsar, FuseState.ENABLE],
  [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot, FuseState.DISABLE],
  // The renderer is loaded from file:// inside app.asar. Disabling this fuse
  // makes Electron reject that entry point with ERR_FILE_NOT_FOUND.
  [FuseV1Options.GrantFileProtocolExtraPrivileges, FuseState.ENABLE],
])
for (const [fuse, expected] of expectedFuses) {
  if (fuses[fuse] !== expected) throw new Error(`Packaged Electron fuse ${fuse} is not hardened`)
}

process.stdout.write(
  `Packaged runtime audit passed (${basename(asarPath)}, ${nativeAddons.length} native addon(s), ${executables.length} executable(s)).\n`,
)
