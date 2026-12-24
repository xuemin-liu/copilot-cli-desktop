import { isAbsolute } from 'node:path'
import { runGithubRead } from './background-exec.js'
import { findWindowsExecutable } from './resolve-copilot.js'
import { findPosixExecutable } from './posix-executables.js'
import { inspectGitEntry, resolveLinkedWorktree } from './git-discovery.js'
import { realPathNative } from './real-path.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { ceilingDirectories } from './git-env.js'
import type { GitRunner } from './git-runner.js'
import { githubRemoteRepository } from './workflow-github.js'
import type { TerminalPullPreview, TerminalPullTarget } from './terminal-pr-preview-types.js'

const query = `query TerminalPullPreview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo, followRenames: false) {
    nameWithOwner
    pullRequest(number: $number) {
      number title state isDraft headRefOid
      statusCheckRollup { state commit { oid } }
    }
  }
}`

/** The caller supplies a main-owned consent prompt and the live session identity check. */
export async function authorizeTerminalPullPreview(target: TerminalPullTarget, isCurrent: () => boolean,
  workspaceRepository: () => Promise<string | null>, confirm: (repository: string | null) => Promise<boolean>): Promise<boolean> {
  if (!isCurrent()) return false
  const repository = await workspaceRepository()
  if (!isCurrent()) return false
  if (repository === `${target.owner}/${target.repository}`.toLowerCase()) return true
  if (!await confirm(repository) || !isCurrent()) return false
  return await workspaceRepository() === repository && isCurrent()
}

/** Inspect the local Git entry before allowing Git to discover an origin for same-repository consent. */
export async function terminalPullRepository(folder: string | null, worktreePath: string | undefined, signal: AbortSignal,
  getRunner: () => Promise<Pick<GitRunner, 'run'> | null>): Promise<string | null> {
  if (!folder || !isAbsolute(folder) || !isLocalFilesystemPath(folder)) return null
  let cwd = await realPathNative(folder).catch(() => null)
  if (!cwd || !isLocalFilesystemPath(cwd)) return null
  if (worktreePath) {
    const linked = await resolveLinkedWorktree(cwd, worktreePath).catch(() => null)
    if (!linked || linked.issue) return null
    cwd = linked.root
  }
  const entry = await inspectGitEntry(cwd).catch(() => null)
  if (!entry || entry.issue || signal.aborted) return null
  const runner = await getRunner()
  if (!runner || signal.aborted) return null
  const ceiling = ceilingDirectories(cwd)
  const origin = await runner.run({ cwd, args: ['remote', 'get-url', 'origin'], kind: 'read', timeoutMs: 8_000, maxStdoutBytes: 8_192, signal,
    environment: { extra: ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {} } }).catch(() => null)
  return origin?.exitCode === 0 && !origin.stdoutTruncated && !origin.cancelled && !origin.timedOut
    ? githubRemoteRepository(origin.stdout.toString('utf8').trim()) : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function decodePullPreview(value: unknown, target: TerminalPullTarget): TerminalPullPreview {
  const response = record(value)
  const repo = record(record(response?.data)?.repository)
  const pull = record(repo?.pullRequest)
  if (typeof repo?.nameWithOwner !== 'string' || repo.nameWithOwner.toLowerCase() !== `${target.owner}/${target.repository}`.toLowerCase()
    || pull?.number !== target.number || typeof pull.title !== 'string' || typeof pull.isDraft !== 'boolean'
    || typeof pull.headRefOid !== 'string' || !/^[a-f0-9]{40}$/.test(pull.headRefOid)) return { kind: 'unavailable' }
  const state = pull.state === 'OPEN' ? (pull.isDraft ? 'draft' : 'open') : pull.state === 'MERGED' ? 'merged' : pull.state === 'CLOSED' ? 'closed' : null
  if (!state) return { kind: 'unavailable' }
  const rollup = record(pull.statusCheckRollup)
  let checks: Extract<TerminalPullPreview, { kind: 'ready' }>['checks'] = 'unknown'
  if ((!response?.errors || (Array.isArray(response.errors) && response.errors.length === 0)) && record(rollup?.commit)?.oid === pull.headRefOid) {
    if (rollup?.state === 'SUCCESS') checks = 'passed'
    if (rollup?.state === 'FAILURE' || rollup?.state === 'ERROR') checks = 'failed'
    if (rollup?.state === 'PENDING' || rollup?.state === 'EXPECTED') checks = 'pending'
  }
  return { kind: 'ready', title: pull.title, state, head: pull.headRefOid, checks }
}

async function githubToken(cwd: string, signal: AbortSignal): Promise<string | null> {
  const executable = process.platform === 'win32'
    ? await findWindowsExecutable('gh', process.env, (file, args, options) => runGithubRead(file, args, { ...options, signal }))
    : await findPosixExecutable('gh')
  signal.throwIfAborted()
  if (!executable || !isAbsolute(executable)) return null
  const result = await runGithubRead(executable, ['auth', 'token', '--hostname', 'github.com'], {
    cwd, env: { ...process.env, GH_PROMPT_DISABLED: '1' }, windowsHide: true, timeout: 8_000, maxBuffer: 8_192, signal, closeStdin: true,
  }).catch(() => null)
  const token = result?.stdout.trim()
  return token && /^[\x21-\x7e]+$/.test(token) ? token : null
}

/** One fixed read-only query. The token and response never leave the main process. */
export async function readTerminalPullPreview(target: TerminalPullTarget, cwd: string, cancellation: AbortSignal,
  isCurrent: () => boolean, getToken = githubToken, request: typeof fetch = fetch): Promise<TerminalPullPreview> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30_000)])
  try {
    if (!isCurrent()) return { kind: 'cancelled' }
    const token = await getToken(cwd, signal)
    if (signal.aborted || !isCurrent()) return { kind: 'cancelled' }
    if (!token) return { kind: 'signed-out' }
    const response = await request('https://api.github.com/graphql', {
      method: 'POST', redirect: 'manual', signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Copilot-CLI-Desktop' },
      body: JSON.stringify({ query, variables: { owner: target.owner, repo: target.repository, number: target.number } }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      return { kind: response.status === 401 ? 'signed-out' : 'unavailable' }
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 256 * 1024) return { kind: 'unavailable' }
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => undefined) }
    if (!isCurrent() || cancellation.aborted) return { kind: 'cancelled' }
    return decodePullPreview(JSON.parse(Buffer.concat(chunks).toString('utf8')), target)
  } catch {
    return { kind: cancellation.aborted || !isCurrent() ? 'cancelled' : 'unavailable' }
  }
}
