import { lstatSync, type Stats } from 'node:fs'
import { join } from 'node:path'

interface MacBuild {
  productName: string
  directories: { output: string }
  mac: { target: Array<{ arch: string[] }> }
}

/** electron-builder uses the plain mac directory for the Intel target. Audit every configured output. */
export function macBundles(build: MacBuild): string[] {
  const arches = new Set(build.mac.target.flatMap(target => target.arch))
  if (!arches.size) throw new Error('No macOS package architectures configured')
  return [...arches].map(arch => {
    if (!['arm64', 'x64', 'universal'].includes(arch)) throw new Error('Unknown macOS package architecture')
    return join(build.directories.output, arch === 'x64' ? 'mac' : 'mac-' + arch, build.productName + '.app')
  })
}

type Inspect = (path: string) => Pick<Stats, 'isFile' | 'mode'> | undefined

/** A working pty.node also needs its adjacent helper. Loading a native build can fall back to a prebuild. */
export function checkMacPty(app: string, inspect: Inspect = path => lstatSync(path, { throwIfNoEntry: false })): void {
  if (!app.endsWith('.app')) return
  const root = join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  const moduleAt = (dir: string) => inspect(join(root, dir, 'pty.node'))
  const native = ['build/Release', 'build/Debug'].filter(dir => moduleAt(dir))
  const prebuilt = ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64']
  const candidates = native.length && !prebuilt.some(moduleAt) ? native : [...native, ...prebuilt]
  for (const dir of candidates) {
    if (!moduleAt(dir)?.isFile()) throw new Error('Missing packaged node-pty module in ' + dir)
    const helper = inspect(join(root, dir, 'spawn-helper'))
    if (!helper?.isFile() || (helper.mode & 0o111) !== 0o111) {
      throw new Error('Missing or non-executable node-pty spawn-helper in ' + dir)
    }
  }
}
