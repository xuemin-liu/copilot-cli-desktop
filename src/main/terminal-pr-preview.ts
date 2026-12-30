import { isAbsolute } from 'node:path'
import { runGithubRead } from './background-exec.js'
import { findWindowsExecutable } from './resolve-copilot.js'
import { findPosixExecutable } from './posix-executables.js'
import { inspectGitEntry, resolveProjectWorktree } from './git-discovery.js'
import { realPathNative } from './real-path.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { ceilingDirectories } from './git-env.js'
import { headRefArgs } from './git-commands.js'
import { scanRepoConfig } from './git-trust.js'
import type { FolderChangesDeps } from './meeting-folder-changes.js'
import { reviewRepository } from './wsl-review-repo.js'
import { isTerminalPullRepository, type TerminalPullDiscovery, type TerminalPullPage, type TerminalPullPreview,
  type TerminalPullSummary, type TerminalPullTarget, type TerminalPullWorkspace } from './terminal-pr-preview-types.js'

const query = `query TerminalPullPreview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo, followRenames: false) {
    nameWithOwner
    pullRequest(number: $number) {
      number title state isDraft headRefOid viewerDidAuthor isCrossRepository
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

type Runtime = () => Promise<Pick<FolderChangesDeps, 'runner' | 'trust'> | null>

export async function terminalPullRepository(folder: string | null, worktreePath: string | undefined, signal: AbortSignal,
  runtime: Runtime): Promise<string | null> {
  return (await terminalPullWorkspace(folder, worktreePath, signal, runtime, { originOnly: true }))?.repository ?? null
}

const validBranch = (branch: unknown): branch is string => typeof branch === 'string' && /^[^\x00-\x20\x7f]{1,1024}$/.test(branch)

/** Only a verified launch folder can establish the origin. A detached HEAD still has a repository. */
export async function terminalPullWorkspace(folder: string | null, worktreePath: string | undefined, signal: AbortSignal,
  runtime: Runtime, options: { originOnly?: boolean; autoWorktree?: string | null } = {}): Promise<TerminalPullWorkspace | null> {
  if (!folder || !isAbsolute(folder) || !isLocalFilesystemPath(folder)) return null
  let cwd = await realPathNative(folder).catch(() => null)
  if (!cwd || !isLocalFilesystemPath(cwd)) return null
  if (worktreePath) {
    const linked = await resolveProjectWorktree(cwd, worktreePath).catch(() => null)
    if (!linked || linked.issue) return null
    cwd = linked.root
  }
  const entry = await inspectGitEntry(cwd).catch(() => null)
  if (!entry || entry.issue || signal.aborted) return null
  const deps = await runtime()
  if (!deps || signal.aborted) return null
  // Even a read from inside the checkout can follow config includes. Check the resolved checkout first.
  const { runner, trust } = deps
  const scan = await scanRepoConfig(runner, cwd, signal, trust).catch(() => null)
  if (!scan || scan.includes === 'held' || signal.aborted) return null
  if (scan.items.length && !await trust.isTrusted(cwd, scan.hash).catch(() => false)) return null
  if (signal.aborted) return null
  const ceiling = ceilingDirectories(cwd)
  const read = async (args: string[]) => {
    const result = await runner.run({ cwd, args, kind: 'read', timeoutMs: 8_000, maxStdoutBytes: 8_192, signal,
      environment: { extra: ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {} } }).catch(() => null)
    if (!result || result.exitCode !== 0 || result.stdoutTruncated || result.cancelled || result.timedOut || signal.aborted) return null
    return result.stdout.toString('utf8').replace(/\r?\n$/, '')
  }
  const origin = await read(['remote', 'get-url', '--all', 'origin'])
  const name = origin && reviewRepository(origin)
  if (!name || !name.startsWith('https://github.com/')) return null
  const repository = name.slice('https://github.com/'.length)
  if (!isTerminalPullRepository(repository)) return null
  if (options.originOnly) return { repository, branch: null }
  if (options.autoWorktree !== undefined) {
    // Copilot may create a worktree after launch. Only trust a branch from this project's own registration.
    // Never execute Git in a CLI-reported folder or let it supply a different origin.
    const linked = options.autoWorktree ? await resolveProjectWorktree(cwd, options.autoWorktree).catch(() => null) : null
    return { repository, branch: validBranch(linked?.branch) ? linked.branch : null }
  }
  const ref = await read(headRefArgs())
  const branch = ref?.startsWith('refs/heads/') && ref.slice('refs/heads/'.length)
  return { repository, branch: validBranch(branch) ? branch : null }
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
  const review = pull.isCrossRepository === true ? 'fork'
    : pull.viewerDidAuthor === false ? 'other-author'
    : pull.viewerDidAuthor === true && pull.isCrossRepository === false ? 'own' : 'unknown'
  return { kind: 'ready', title: pull.title, state, head: pull.headRefOid, checks, review }
}

export async function githubToken(cwd: string, signal: AbortSignal, program?: string): Promise<string | null> {
  const executable = program ?? (process.platform === 'win32'
    ? await findWindowsExecutable('gh', process.env, (file, args, options) => runGithubRead(file, args, { ...options, signal }))
    : await findPosixExecutable('gh'))
  signal.throwIfAborted()
  if (!executable || !isAbsolute(executable)) return null
  const result = await runGithubRead(executable, ['auth', 'token', '--hostname', 'github.com'], {
    cwd, env: { ...process.env, GH_PROMPT_DISABLED: '1' }, windowsHide: true, timeout: 8_000, maxBuffer: 8_192, signal, closeStdin: true,
  }).catch(() => null)
  const token = result?.stdout.trim()
  return token && /^[\x21-\x7e]+$/.test(token) ? token : null
}

type ReadFailure = { kind: 'signed-out' | 'unavailable' | 'cancelled' }

export async function readTerminalPullPreview(target: TerminalPullTarget, cwd: string, cancellation: AbortSignal,
  isCurrent: () => boolean, getToken = githubToken, request: typeof fetch = fetch): Promise<TerminalPullPreview> {
  return readQuery({ query, variables: { owner: target.owner, repo: target.repository, number: target.number } },
    value => decodePullPreview(value, target), cwd, cancellation, isCurrent, getToken, request)
}

/** Both fixed queries use the same bounds. Only decoded preview fields leave the process making the request. */
async function readQuery<T>(body: { query: string; variables: object }, decode: (value: unknown) => T,
  cwd: string, cancellation: AbortSignal, isCurrent: () => boolean, getToken: typeof githubToken, request: typeof fetch): Promise<T | ReadFailure> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30_000)])
  try {
    if (signal.aborted || !isCurrent()) return { kind: 'cancelled' }
    const token = await getToken(cwd, signal)
    if (signal.aborted || !isCurrent()) return { kind: 'cancelled' }
    if (!token) return { kind: 'signed-out' }
    const response = await request('https://api.github.com/graphql', {
      method: 'POST', redirect: 'manual', signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Copilot-CLI-Desktop' },
      body: JSON.stringify(body),
    })
    if (cancellation.aborted || !isCurrent()) {
      await response.body?.cancel()
      return { kind: 'cancelled' }
    }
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
    return decode(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    return { kind: cancellation.aborted || !isCurrent() ? 'cancelled' : 'unavailable' }
  }
}

const openPullsQuery = `query TerminalOpenPulls($owner: String!, $repo: String!, $branch: String, $readBranch: Boolean!, $readOpen: Boolean!, $branchAfter: String, $openAfter: String) {
  repository(owner: $owner, name: $repo, followRenames: false) {
    nameWithOwner
    matches: pullRequests(first: 50, after: $branchAfter, states: [OPEN], headRefName: $branch) @include(if: $readBranch) { ...Page }
    open: pullRequests(first: 50, after: $openAfter, states: [OPEN], orderBy: {field: CREATED_AT, direction: DESC}) @include(if: $readOpen) { ...Page }
  }
}
fragment Page on PullRequestConnection {
  pageInfo { hasNextPage endCursor }
  nodes { number title baseRefName headRefName isCrossRepository baseRepository { nameWithOwner } headRepository { nameWithOwner } }
}`

function validCursor(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9+/=_-]{1,1024}$/.test(value)
}

function isPullWorkspace(value: unknown): value is TerminalPullWorkspace {
  const workspace = record(value)
  return !!workspace && isTerminalPullRepository(workspace.repository)
    && (workspace.branch === null || validBranch(workspace.branch))
}

export function isPullPage(value: unknown): value is TerminalPullPage {
  const page = record(value)
  return !!page && isPullWorkspace(page)
    && (page.openAfter === null || validCursor(page.openAfter))
    && (page.branchAfter === null || (page.branch !== null && validCursor(page.branchAfter)))
    && (page.openAfter !== null || page.branchAfter !== null)
}

/** Check the Linux worker's reply at the Windows boundary before giving it to the renderer. */
export function checkedPullList(result: TerminalPullDiscovery, page: TerminalPullPage | null): TerminalPullDiscovery {
  const raw = result.workspace
  if (raw !== null && (!isPullWorkspace(raw) || (page &&
    (raw.repository !== page.repository || raw.branch !== page.branch)))) throw new Error('Unexpected Linux repository')
  const workspace = raw && { repository: raw.repository, branch: raw.branch }
  if (result.kind !== 'ready') {
    if (!['unknown', 'cancelled', 'unavailable', 'signed-out'].includes(result.kind)) throw new Error('Invalid PR list status')
    return { kind: result.kind, workspace }
  }
  if (!workspace || !Array.isArray(result.pulls) || result.pulls.length > 100 || result.pulls.some(pull =>
    !Number.isInteger(pull.number) || pull.number < 1 || pull.number > 2147483647 || typeof pull.title !== 'string'
    || typeof pull.base !== 'string' || typeof pull.matchesBranch !== 'boolean' || (pull.matchesBranch && !workspace.branch))
    || (result.next !== null && (!isPullPage(result.next) || result.next.repository !== workspace.repository
      || result.next.branch !== workspace.branch))) throw new Error('Invalid Linux PR page')
  const pulls = result.pulls.map(({ number, title, base, matchesBranch }) => ({ number, title, base, matchesBranch }))
  const next = result.next && { ...workspace, openAfter: result.next.openAfter, branchAfter: result.next.branchAfter }
  return { kind: 'ready', workspace, pulls, next }
}

export function checkedPullPreview(result: TerminalPullPreview): TerminalPullPreview {
  if (result.kind === 'ready' && typeof result.title === 'string' && typeof result.head === 'string' && /^[a-f0-9]{40}$/.test(result.head)
    && ['open', 'closed', 'merged', 'draft'].includes(result.state) && ['passed', 'failed', 'pending', 'unknown'].includes(result.checks)) {
    const { title, head, state, checks, review } = result
    return { kind: 'ready', title, head, state, checks,
      review: review === 'own' || review === 'fork' || review === 'other-author' ? review : 'unknown' }
  }
  return { kind: result.kind === 'signed-out' || result.kind === 'cancelled' ? result.kind : 'unavailable' }
}

function decodeOpenPulls(value: unknown, workspace: TerminalPullWorkspace, page: TerminalPullPage | null) {
  const { repository, branch } = workspace
  const response = record(value)
  const repo = record(record(response?.data)?.repository)
  const matchesRepo = (name: unknown) => typeof name === 'string' && name.toLowerCase() === repository
  if (!matchesRepo(repo?.nameWithOwner) || (response?.errors !== undefined &&
    (!Array.isArray(response.errors) || response.errors.length))) throw new Error('Incomplete PR list')
  const pulls = new Map<number, TerminalPullSummary>()
  const readPage = (connection: unknown, previous: string | null, branchOnly: boolean) => {
    const result = record(connection)
    const info = record(result?.pageInfo)
    if (!Array.isArray(result?.nodes) || result.nodes.length > 50 || typeof info?.hasNextPage !== 'boolean'
      || (info.hasNextPage && (!result.nodes.length || !validCursor(info.endCursor) || info.endCursor === previous))) {
      throw new Error('Invalid PR page')
    }
    for (const node of result.nodes) {
      const pull = record(node)
      if (!matchesRepo(record(pull?.baseRepository)?.nameWithOwner) || typeof pull?.number !== 'number'
        || !Number.isInteger(pull.number) || pull.number < 1 || pull.number > 2147483647
        || typeof pull.title !== 'string' || typeof pull.baseRefName !== 'string' || typeof pull.headRefName !== 'string'
        || typeof pull.isCrossRepository !== 'boolean') throw new Error('Invalid PR entry')
      // headRefName also returns forks with the same branch name. They still belong in the open list.
      const matchesBranch = branch !== null && pull.headRefName === branch && !pull.isCrossRepository
        && matchesRepo(record(pull.headRepository)?.nameWithOwner)
      if (!branchOnly || matchesBranch) {
        pulls.set(pull.number, { number: pull.number, title: pull.title, base: pull.baseRefName, matchesBranch })
      }
    }
    return info.hasNextPage ? info.endCursor as string : null
  }
  const openAfter = !page || page.openAfter ? readPage(repo?.open, page?.openAfter ?? null, false) : null
  const branchAfter = branch && (!page || page.branchAfter) ? readPage(repo?.matches, page?.branchAfter ?? null, true) : null
  const next = openAfter || branchAfter ? { ...workspace, openAfter, branchAfter } : null
  return { kind: 'ready' as const, pulls: [...pulls.values()], next }
}

export async function readTerminalPulls(workspace: TerminalPullWorkspace | null, page: TerminalPullPage | null,
  cwd: string, cancellation: AbortSignal, isCurrent: () => boolean, getToken = githubToken, request: typeof fetch = fetch): Promise<TerminalPullDiscovery> {
  if (!isCurrent() || cancellation.aborted) return { kind: 'cancelled', workspace: null }
  if (!workspace) return { kind: 'unknown', workspace: null }
  if (page && (!isPullPage(page) || page.repository !== workspace.repository || page.branch !== workspace.branch)) {
    return { kind: 'cancelled', workspace: null }
  }
  const [owner, repo] = workspace.repository.split('/')
  const variables = {
    owner, repo, branch: workspace.branch, readBranch: !!workspace.branch && (!page || !!page.branchAfter),
    readOpen: !page || !!page.openAfter, branchAfter: page?.branchAfter ?? null, openAfter: page?.openAfter ?? null,
  }
  const result = await readQuery({ query: openPullsQuery, variables }, value => decodeOpenPulls(value, workspace, page),
    cwd, cancellation, isCurrent, getToken, request)
  return { ...result, workspace }
}
