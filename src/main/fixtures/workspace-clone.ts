import { pathToFileURL } from 'node:url'
import type { GitRunOptions } from '../git-runner.js'

/** Only the test runner changes transport. Leave the supplied address and the clone's origin intact. */
export function localClone(options: GitRunOptions, address: string, bare: string): GitRunOptions {
  if (options.kind !== 'network') return options
  if (!options.args.includes('clone') || options.args.at(-2) !== address || options.args.at(-1) !== '.') throw new Error('Unexpected network operation')
  return {
    ...options, args: ['-c', 'url.' + pathToFileURL(bare).href + '.insteadOf=' + address, ...options.args],
    environment: { extra: { ...options.environment?.extra, GIT_ALLOW_PROTOCOL: 'file' } },
  }
}
