import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/**
 * The console that comes with node-pty passes a program's questions to the terminal. The one built into Windows answers
 * `CSI c` itself, before our answer about status reports can arrive, and Claude Code then sends none.
 *
 * node-pty quietly uses the built-in console host when only OpenConsole.exe is missing, so look for both files.
 */
export function bundledConsoleAvailable(root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))): boolean {
  // node-pty loads the first of these. The packaged app also has one that was built for it.
  const folder = ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`].find(name => existsSync(join(root, name, 'conpty.node')))
  return folder !== undefined && ['conpty.dll', 'OpenConsole.exe'].every(file => existsSync(join(root, folder, 'conpty', file)))
}
