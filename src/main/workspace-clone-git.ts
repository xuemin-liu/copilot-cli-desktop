import type { BigIntStats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gitSucceeded, type GitRunner, type GitRunOptions, type GitRunResult } from './git-runner.js'
import { samePath } from './host-path.js'
import { scanRepoConfig } from './git-trust.js'
import { CloneProblem, type ClonePhase, type CloneSource } from './workspace-clone-source.js'

const REWRITE = 'Git settings change this repository address. Use a direct clone URL that Git will leave unchanged.'
const VERIFY = 'Git could not verify the cloned repository.'
/** The phrases that name a place to look. The default is this computer's. A WSL clone names the distribution instead. */
export interface CloneWording {
  exists: string
  changed: string
  local: string
  noGit: string
  /** Follows "Clone completed at <folder>." and what happened to the workspace. */
  open: string
  hostKey: string
  signIn: string
  conditional: string
}

export const HOST_CLONE_WORDING: CloneWording = {
  exists: 'That destination already exists. Choose a new folder name or use Project folder to open an existing repository.',
  changed: 'The destination changed. Choose a local folder again.',
  local: 'Choose a local parent folder on this computer. To clone into WSL, choose WSL under Clone into. Network shares are not supported.',
  noGit: 'Could not find a supported local Git. Check your Git installation.',
  open: 'Use Project folder to open it if needed.',
  hostKey: 'SSH could not verify the host. Check the host key with your local SSH client.',
  signIn: 'Git could not sign in. Check repository access and your local Git credentials or SSH key, then try again.',
  conditional: 'Git cannot confirm this address with your conditional Git settings. Clone it separately and open the project folder.',
}
const FIVE_MINUTES = 5 * 60_000

/** Git diagnostics can contain credentials, arbitrary remote messages and terminal escapes. Only return fixed text. */
function gitFailure(result: GitRunResult, fallback: string, wording: CloneWording): CloneProblem {
  if (result.timedOut) return new CloneProblem('Git timed out. Check the connection and try again.')
  if (/filename too long|file name too long/i.test(result.stderr)) return new CloneProblem('A file path is too long. Choose a shorter destination path.')
  if (/redirect|returned error: 3\d\d/i.test(result.stderr)) return new CloneProblem('This address redirects. Use the direct clone URL, usually ending in .git.')
  if (/host key verification|host identification has changed/i.test(result.stderr)) return new CloneProblem(wording.hostKey)
  if (/authentication|permission denied|could not read (username|password)|terminal prompts disabled|returned error: (401|403)/i.test(result.stderr)) {
    return new CloneProblem(wording.signIn)
  }
  if (/could not (resolve|connect)|failed to connect|connection (timed out|refused)|network is unreachable/i.test(result.stderr)) {
    return new CloneProblem('Git could not reach the host. Check the address and network connection.')
  }
  return new CloneProblem(fallback)
}

interface CloneGitOptions {
  runner: Pick<GitRunner, 'run'>
  source: CloneSource
  target: string
  signal: AbortSignal
  progress(phase: ClonePhase, percent?: number): void
  checkTarget(): Promise<void>
  wording?: CloneWording
}

type ReadGit = (args: string[], allowMissing?: boolean) => Promise<string | null>

/** Check both the empty folder and the repository context that Git will enter during clone.
 * Return whether we can request SSH batch mode without overriding a configured SSH command. */
async function checkAddress(read: ReadGit, target: string, address: string, conditionalProblem: string): Promise<boolean> {
  const keys = (await read(['config', '--includes', '-z', '--name-only', '--get-regexp',
    '^(includeif\\..*|core\\.sshcommand|remote\\.origin\\..*|url\\..*\\.pushinsteadof)$'], true) ?? '').split('\0')
  const future = ['--git-dir=' + join(target, '.git')]
  const conditional = keys.some(key => key.startsWith('includeif.'))
  const dynamic = /^includeif\.(?!gitdir(\/i)?:)/i
  if (keys.some(key => dynamic.test(key))) throw new CloneProblem(conditionalProblem)
  if (keys.some(key => key.startsWith('remote.origin.'))) throw new CloneProblem(REWRITE)
  if (conditional || keys.some(key => key.endsWith('.pushinsteadof'))) {
    // "config" ignores gitdir includes until .git exists. "var -l" evaluates them with the
    // explicit future Git directory, including relative and nested files. This output can
    // contain secrets and multiline values. Only use it to refuse settings, never forward it.
    const settings = await read([...future, 'var', '-l'])
    if (!settings) throw new CloneProblem(conditionalProblem)
    for (const line of settings.split(/\r?\n/)) {
      if (dynamic.test(line)) throw new CloneProblem(conditionalProblem)
      if (line.startsWith('remote.origin.')) throw new CloneProblem(REWRITE)
      const push = /^url\..*\.pushinsteadof=(.*)$/.exec(line)
      if (push && address.startsWith(push[1]!)) throw new CloneProblem(REWRITE)
    }
  }
  for (const prefix of [[], future]) {
    if (await read([...prefix, 'ls-remote', '--get-url', '--', address]) !== address) throw new CloneProblem(REWRITE)
  }
  return !conditional && !keys.includes('core.sshcommand')
}

/** Copy only non-program checkout preferences into the isolated commands. Preserve the
 * precedence of repeated values. Local config must never acquire protected directory trust. */
async function checkoutSettings(read: ReadGit): Promise<string[]> {
  const allowed = /^(core\.(longpaths|autocrlf|eol|safecrlf|symlinks)|safe\.directory)$/
  const result = await read(['config', '--includes', '--show-scope', '-z', '--get-regexp', allowed.source], true)
  const records = (result ?? '').split('\0')
  const args: string[] = []
  for (let i = 0; i + 1 < records.length; i += 2) {
    const scope = records[i]
    const pair = records[i + 1]!
    const key = pair.split('\n', 1)[0]!
    if (!allowed.test(key)) throw new CloneProblem(VERIFY)
    if (key === 'safe.directory' && scope !== 'system' && scope !== 'global') continue
    args.push('-c', pair.replace('\n', '='))
  }
  return args
}

/** The only network operation is clone. No template, checkout, LFS or submodule content participates in it. */
export async function cloneRepository(options: CloneGitOptions): Promise<{ lfs: boolean | null }> {
  const { runner, source, target, signal, progress, checkTarget } = options
  const wording = options.wording ?? HOST_CLONE_WORDING
  const failure = (result: GitRunResult, fallback: string) => gitFailure(result, fallback, wording)
  const { address, protocol } = source
  const ceiling = { GIT_CEILING_DIRECTORIES: dirname(target) }
  const gitDirectory = () => lstat(join(target, '.git'), { bigint: true }).catch(() => undefined)
  let downloaded: BigIntStats | undefined
  const run = async (args: string[], settings: Partial<GitRunOptions> = {}): Promise<GitRunResult> => {
    await checkTarget()
    if (downloaded) {
      const current = await gitDirectory()
      if (!current?.isDirectory() || current.dev !== downloaded.dev || current.ino !== downloaded.ino) throw new CloneProblem(VERIFY)
    } else if ((await readdir(target)).length) throw new CloneProblem('The new folder is no longer empty. Choose another name.')
    signal.throwIfAborted()
    try {
      return await runner.run({ cwd: target, args, signal, disableHooks: true, environment: { extra: ceiling }, ...settings })
    } catch (error) {
      if (error instanceof Error && error.message === 'Use Git 2.55 or later for this operation with conditional includes') {
        throw new CloneProblem(error.message + '.')
      }
      throw new CloneProblem('Could not run Git. Check your Git installation and folder permissions.')
    }
  }
  const read = async (args: string[], allowMissing = false): Promise<string | null> => {
    const result = await run(args)
    if (allowMissing && result.exitCode === 1 && !result.cancelled && !result.timedOut && !result.stdoutTruncated) return null
    if (!gitSucceeded(result)) throw failure(result, VERIFY)
    return result.stdout.toString('utf8').replace(/\r?\n$/, '')
  }

  const canUseBatchMode = await checkAddress(read, target, address, wording.conditional)

  progress('cloning')
  const idle = new AbortController()
  const timer = setTimeout(() => idle.abort(), FIVE_MINUTES)
  let reported = -1
  try {
    const result = await run([
      '-c', 'http.followRedirects=false', '-c', 'submodule.recurse=false',
      ...(protocol === 'https' ? ['-c', 'http.' + address + '.followRedirects=false'] : []),
      'clone', '--no-checkout', '--no-local', '--no-recurse-submodules', '--template=', '--origin', 'origin', '--progress', '--', address, '.',
    ], {
      kind: 'network', signal: AbortSignal.any([signal, idle.signal]), timeoutMs: 30 * 60_000,
      onOutput(stream, text) {
        timer.refresh()
        if (stream !== 'stderr') return
        // Only monotonic numbers and known phases cross IPC. Never relay the remote's text.
        for (const match of text.matchAll(/(?:^|[\r\n])(Receiving objects|Resolving deltas): +(\d{1,3})%/g)) {
          const percent = Number(match[2])
          const resolving = match[1] === 'Resolving deltas'
          const position = (resolving ? 101 : 0) + percent
          if (percent > 100 || position <= reported) continue
          reported = position
          progress(resolving ? 'resolving' : 'cloning', percent)
        }
      },
      environment: {
        sshBatchMode: protocol === 'ssh' && canUseBatchMode,
        extra: { ...ceiling, GIT_ALLOW_PROTOCOL: protocol },
      },
    })
    if (idle.signal.aborted) throw new CloneProblem('No progress from Git for five minutes. Check your connection and sign-in.')
    if (!gitSucceeded(result)) throw failure(result, 'Git could not clone the repository. Check the URL and your access to it.')
  } finally {
    clearTimeout(timer)
  }

  progress('verifying')
  await checkTarget()
  downloaded = await gitDirectory()
  if (!downloaded?.isDirectory()) throw new CloneProblem(VERIFY)
  const config = await scanRepoConfig(runner, target, signal).catch(() => null)
  if (!config || config.items.length || config.includes !== 'none') throw new CloneProblem(VERIFY)
  const root = await read(['rev-parse', '--show-toplevel'])
  if (!root || !samePath(root, target)
    || await read(['config', '--local', '--get-all', 'remote.origin.url']) !== address) throw new CloneProblem(VERIFY)
  if (await read(['remote', 'get-url', '--all', 'origin']) !== address
    || await read(['remote', 'get-url', '--push', '--all', 'origin']) !== address) throw new CloneProblem(REWRITE)

  const headArgs = ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']
  const head = await read(headArgs, true)
  if (head === null) {
    // A remote whose default branch is broken can also leave an unborn HEAD. Only accept an empty repository.
    if (!(await read(['symbolic-ref', '--quiet', 'HEAD']))?.startsWith('refs/heads/')
      || await read(['for-each-ref', '--count=1', '--format=%(refname)']) !== '') throw new CloneProblem(VERIFY)
    return { lfs: false }
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new CloneProblem(VERIFY)
  progress('checkout')
  // The network step used the user's credentials. Now isolate the checkout from *all* user/system
  // filter drivers (including required LFS smudge), even conditional ones. Keep the tracking branch.
  // checkout-index without --force refuses to replace a file that appeared during the download.
  const settings = await checkoutSettings(read)
  for (const args of [['read-tree', head], ['checkout-index', '--all', '--index']]) {
    const result = await run([...settings, '-c', 'submodule.recurse=false', ...args], {
      kind: 'write',
      environment: { extra: { ...ceiling, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } },
    })
    if (!gitSucceeded(result)) {
      if (/already exists, no checkout/i.test(result.stderr)) {
        throw new CloneProblem('Git could not check out the files. A file appeared in the folder or the repository contains names that differ only by case. Try a new folder on a case-sensitive file system.')
      }
      throw failure(result, 'Git could not check out the files. Check disk space, folder permissions and the destination path.')
    }
  }

  progress('verifying')
  // Bounded reads. If the list is too large, give a conservative notice instead of assuming no LFS.
  let lfs: boolean | null = null
  const files = await run(['ls-files', '-z'])
  if (!files.stdoutTruncated) {
    if (!gitSucceeded(files)) throw failure(files, VERIFY)
    const attrs = await run(['check-attr', '--cached', '-z', '--stdin', 'filter'], { stdin: files.stdout })
    if (!attrs.stdoutTruncated) {
      if (!gitSucceeded(attrs)) throw failure(attrs, VERIFY)
      lfs = attrs.stdout.includes(Buffer.from('\0filter\0lfs\0'))
    }
  }
  if (await read(headArgs) !== head) throw new CloneProblem(VERIFY)
  return { lfs }
}
