import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { GitRunner, resolveGitExecutable } from '../git-runner.js'
import { GitTrustStore } from '../git-trust.js'

/** A repository with one committed file, and the hardened runner and trust store the desktop uses. */
export async function repository(environment: NodeJS.ProcessEnv = {}) {
  const base = await mkdtemp(join(tmpdir(), 'meeting-folder-'))
  const folder = join(base, 'repo')
  const env = {
    ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
    GIT_AUTHOR_NAME: 'Check', GIT_AUTHOR_EMAIL: 'check@example.com', GIT_COMMITTER_NAME: 'Check', GIT_COMMITTER_EMAIL: 'check@example.com',
  }
  await writeFile(join(base, 'gitconfig'), '[core]\n\tautocrlf = false\n')
  execFileSync('git', ['init', '-q', folder], { env })
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: folder, env, encoding: 'utf8' })
  await writeFile(join(folder, 'login.cfg'), 'retry = 1\n')
  git('add', 'login.cfg')
  git('commit', '-q', '-m', 'init')
  const executable = await resolveGitExecutable()
  assert.ok(executable, 'git is installed')
  const runner = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(base, 'no-hooks'), trackProcess: null, baseEnvironment: env })
  const cli = (command: string, selected: string[] = [], input?: unknown) =>
    spawnSync(process.execPath, [resolve('resources/pr-workflows/local-review.mjs'), command, ...selected],
      { cwd: folder, env, encoding: 'utf8', input: JSON.stringify(input), timeout: 30_000 })
  const snapshot = (selected: string[] = []) => {
    const result = cli('snapshot', selected)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { folder, git, runner, cli, snapshot, trust: new GitTrustStore(join(base, 'trust.json')), cleanup: () => rm(base, { recursive: true, force: true }) }
}
