import { execFile, type ExecException } from 'node:child_process'
import { runGithubRead } from './background-exec.js'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { githubCliApi, readFailure } from './workflow-github.js'
import { readLiveRevision } from '../../resources/pr-workflows/pr-revision.mjs'

// Set only in the dedicated Linux workspace process. Never resolve credentials
// in an untrusted checkout or use Windows executables from the interop PATH.
let linuxTools: { git: string; gh: string | null } | undefined
export function setLinuxForgeTools(tools: NonNullable<typeof linuxTools>): void { linuxTools = tools }

const SHA_RE = /^[0-9a-f]{40,64}$/i
const EXPLICIT_APPROVAL_FIRST_LINE_RE = /^Approved at ([0-9a-f]{40,64})(?:\b|$)/i
const REVIEWED_BASE_RE = /\bReviewed base:\s*([0-9a-f]{40,64})\b/i
const FINDING_LABEL_LINE_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+|#+\s+)?(?:\*\*|__|`)?(?:blocking|non-blocking|nit)(?:\*\*|__|`)?(?:\s*\[[^\]]+\])?\s*[:—–-]/im
const FINDING_BOLD_RE = /\*\*(?:blocking|non-blocking|nit)\*\*/i

export interface ForgeEvidenceItem {
  kind: 'review' | 'inline' | 'issue'
  id: number
  parentReviewId?: number
  location?: Record<string, string | number>
  state?: string
  user: string
  userId: string | number | null
  body: string
  commitId: string | null
  createdAtMs: number | null
}

type SupportedForge = 'github' | 'gitee' | 'gitea' | 'gitlab'

export interface ForgePullEvidenceSnapshot {
  forge: SupportedForge
  open: boolean
  merged: boolean
  head: string
  base: string
  /** PR metadata for diagnostics only. It can lag the live target branch indefinitely. */
  reportedBase?: string
  /** The forge's own answer, which can lag the live base. Null or missing: not known. */
  mergeable?: boolean | null
  sameRepo: boolean
  actorId: string | number | null
  actorLogin: string | null
  items: ForgeEvidenceItem[]
  reviewContext?: { title: string; description: string }
  pull?: {
    number: number
    authorId: number | null
    headRef: string
    baseRef: string
    headRepo: string
    baseRepo: string
  }
}

export function hasPrReviewLimitRecord(snapshot: ForgePullEvidenceSnapshot, recordId: string, heading: string): boolean {
  return snapshot.items.some((item) => {
    if (item.kind !== 'issue' || String(item.id) !== recordId) return false
    if (snapshot.actorId !== null && item.userId !== null) {
      if (String(snapshot.actorId) !== String(item.userId)) return false
    } else if (snapshot.actorId !== null || snapshot.actorLogin) {
      if (!snapshot.actorLogin || item.user.toLowerCase() !== snapshot.actorLogin.toLowerCase()) return false
    }
    const [first, head, base, ...body] = item.body.split(/\r?\n/)
    return first === heading && head === `Live head: ${snapshot.head}` && base === `Live base: ${snapshot.base}`
      && body.some((line) => line.trim().length > 0)
  })
}

export interface ParsedForgeEndpoint {
  forge: SupportedForge | 'probe'
  httpOrigin: string
  host: string
  hostname: string
  protocol: 'https' | 'http'
  repoPath: string
  prNumber: number
}

const probedOriginKinds = new Map<string, 'github' | 'gitea' | 'gitlab' | 'unsupported'>()

export function clearForgeProbeCacheForTests(): void {
  probedOriginKinds.clear()
}

function parseRemoteOrigin(rawOrigin: string): {
  scheme: string
  host: string
  hostname: string
  repoPath: string
} | null {
  const raw = rawOrigin.trim()
  if (!raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      if (!parsed.hostname) return null
      const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
      if (!repoPath.includes('/')) return null
      return {
        scheme: parsed.protocol.replace(/:$/, '').toLowerCase(),
        host: parsed.host.toLowerCase(),
        hostname: parsed.hostname.toLowerCase(),
        repoPath,
      }
    } catch {
      return null
    }
  }
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(raw)
  if (scp && !/^[A-Za-z]:[\\/]/.test(raw)) {
    const repoPath = scp[2]!.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
    if (!repoPath.includes('/')) return null
    return {
      scheme: 'ssh',
      host: scp[1]!.toLowerCase(),
      hostname: scp[1]!.toLowerCase(),
      repoPath,
    }
  }
  return null
}

// SSH endpoints whose public PR pages use a different hostname. Never rewrite a Git remote.
const reviewWebHosts = new Map([
  ['ssh.github.com:443', 'github.com'],
  ['altssh.gitlab.com:443', 'gitlab.com'],
  ['altssh.bitbucket.org:443', 'bitbucket.org'],
  ['ssh.bitbucket.org', 'bitbucket.org'],
  ['ssh.bitbucket.org:22', 'bitbucket.org'],
])

/** Check the URL independently: the evidence endpoint takes its repository path from origin when both are supplied. */
export function reviewOriginMatchesPull(origin: string, prUrl: string, number: number, mode: 'strict' | 'allow-custom-path' | 'numeric-retry' = 'strict'): boolean {
  let url: URL
  try { url = new URL(prUrl) } catch { return false }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
  const pull = /^\/(.+?)\/(pulls?|pull-requests|pullrequest|(?:-\/)?merge_requests)\/(\d+)(?:\/|$)/i.exec(url.pathname)
  if (!pull) return mode === 'allow-custom-path'
  const remote = parseRemoteOrigin(origin)
  if (!remote || Number(pull[3]) !== number) return false
  const webPath = pull[1]!.toLowerCase()
  const route = pull[2]!.toLowerCase()
  const clonePath = remote.repoPath.toLowerCase()

  // Azure Repos uses separate SSH and web hosts and inserts _git only in the web path.
  if (remote.scheme === 'ssh' && remote.hostname === 'ssh.dev.azure.com') {
    const azure = /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(clonePath)
    return !!azure && url.origin === 'https://dev.azure.com' && route === 'pullrequest'
      && webPath === azure[1] + '/' + azure[2] + '/_git/' + azure[3]
  }
  if (remote.scheme === 'ssh') {
    // A numeric review on an SSH clone uses the default HTTPS endpoint.
    const webHost = reviewWebHosts.get(remote.host) ?? (mode === 'numeric-retry' ? remote.hostname : undefined)
    if (webHost ? url.origin !== 'https://' + webHost : remote.hostname !== url.hostname) return false
  } else if (remote.scheme + ':' !== url.protocol || remote.host !== url.host) return false
  if (webPath === clonePath) return true

  // Bitbucket Data Center uses /scm/ for HTTP clones and just project/repo over SSH.
  if (route === 'pull-requests') {
    const bitbucket = /^((?:.+\/)?)projects\/([^/]+)\/repos\/([^/]+)$/.exec(webPath)
    if (bitbucket) {
      const prefix = remote.scheme === 'ssh' ? '' : bitbucket[1] + 'scm/'
      return clonePath === prefix + bitbucket[2] + '/' + bitbucket[3]
    }
  }
  return false
}

export function resolveTrustedForgeEndpoint(options: {
  origin: string
  prNumber: number | null
  prUrl: string | null
  allowHttpOrigin?: string | null
}): ParsedForgeEndpoint | null {
  const parsedOrigin = parseRemoteOrigin(options.origin)
  // These SSH transports use the same public API as their canonical PR URL.
  // Keep the original Git URL for branch verification.
  const webHost = parsedOrigin?.scheme === 'ssh' && reviewWebHosts.get(parsedOrigin.host)
  if (parsedOrigin && webHost) parsedOrigin.host = parsedOrigin.hostname = webHost
  let parsedUrl: URL | null = null
  if (options.prUrl) {
    try {
      parsedUrl = new URL(options.prUrl)
    } catch {
      return null
    }
    if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || parsedUrl.username || parsedUrl.password) {
      return null
    }
    if (parsedOrigin && parsedOrigin.hostname !== parsedUrl.hostname.toLowerCase()) {
      return null
    }
    if (parsedOrigin && (parsedOrigin.scheme === 'http' || parsedOrigin.scheme === 'https') && parsedOrigin.host !== parsedUrl.host.toLowerCase()) {
      return null
    }
  }

  // Local filesystem bare origins used in offline tests have neither parsedOrigin nor matching host if no prUrl:
  if (!parsedOrigin && !parsedUrl) return null
  if (options.prNumber === null || !Number.isSafeInteger(options.prNumber) || options.prNumber < 1) return null

  // For non-HTTP(S) origins (e.g. ssh://git@host:2222/...), never carry the SSH port into HTTPS!
  const httpOrigin = parsedUrl
    ? parsedUrl.origin.toLowerCase()
    : parsedOrigin!.scheme === 'http' || parsedOrigin!.scheme === 'https'
      ? `${parsedOrigin!.scheme}://${parsedOrigin!.host}`
      : options.allowHttpOrigin && (() => {
          try { return new URL(options.allowHttpOrigin).hostname.toLowerCase() === parsedOrigin!.hostname } catch { return false }
        })()
        ? new URL(options.allowHttpOrigin!).origin.toLowerCase()
        : `https://${parsedOrigin!.hostname}`

  if (httpOrigin.startsWith('http://')) {
    const originIsSameHttp = parsedOrigin?.scheme === 'http' && `http://${parsedOrigin.host}` === httpOrigin
    const explicitAllowed = options.allowHttpOrigin?.trim().replace(/\/+$/, '').toLowerCase() === httpOrigin
    if (!originIsSameHttp && !explicitAllowed) {
      return null
    }
  }

  const hostname = parsedUrl?.hostname.toLowerCase() ?? parsedOrigin!.hostname
  const host = parsedUrl?.host.toLowerCase()
    ?? (parsedOrigin!.scheme === 'http' || parsedOrigin!.scheme === 'https' ? parsedOrigin!.host : parsedOrigin!.hostname)
  const pathStr = parsedUrl?.pathname ?? ''

  // Bitbucket (Cloud & Server/DC) and Azure DevOps (Cloud & Server) have no built-in REST poller here; return null so seat receipts apply.
  if (
    hostname === 'bitbucket.org'
    || hostname === 'dev.azure.com'
    || hostname.endsWith('.visualstudio.com')
    || /\/(?:pull-requests|pullrequest|_git)\//i.test(pathStr)
  ) {
    return null
  }

  const forge: ParsedForgeEndpoint['forge'] = hostname === 'gitee.com'
    ? 'gitee'
    : /\/merge_requests\//i.test(pathStr)
      ? 'gitlab'
      : hostname === 'github.com' ? 'github' : 'probe'

  let repoPath = parsedOrigin?.repoPath ?? ''
  if (!repoPath && parsedUrl) {
    const segs = parsedUrl.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
    const mrIdx = segs.findIndex((s) => s.toLowerCase() === 'merge_requests')
    const prIdx = segs.findIndex((s) => /^(?:pulls?)$/i.test(s))
    if (mrIdx >= 2) repoPath = segs.slice(0, segs[mrIdx - 1] === '-' ? mrIdx - 1 : mrIdx).join('/')
    else if (prIdx >= 1) repoPath = segs.slice(0, prIdx).join('/')
  }
  if (!repoPath) return null

  return {
    forge,
    httpOrigin,
    host,
    hostname,
    protocol: httpOrigin.startsWith('http://') ? 'http' : 'https',
    repoPath,
    prNumber: options.prNumber,
  }
}

async function readHostBoundGitCredentials(
  runner: GitRunner | null,
  cwd: string,
  endpoint: Pick<ParsedForgeEndpoint, 'forge' | 'protocol' | 'host'>,
): Promise<Record<string, string>> {
  if (!runner) return {}
  const credOut = await new Promise<string>((resolveOut) => {
    let settled = false
    const finish = (val: string): void => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      resolveOut(val)
    }
    const child = execFile(
      linuxTools?.git ?? 'git',
      ['credential', 'fill'],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        windowsHide: true,
        timeout: 6_000,
      },
      (err, stdout) => finish(err ? '' : String(stdout)),
    )
    const hardTimer = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      try { child.kill('SIGKILL') } catch {}
      finish('')
    }, 7_000)
    hardTimer.unref?.()
    child.stdin?.end(`protocol=${endpoint.protocol}\nhost=${endpoint.host}\n\n`)
  })
  if (!credOut) return {}
  const fields = new Map<string, string>()
  for (const line of credOut.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }
  return gitCredentialHeaders(endpoint.forge, fields.get('username') ?? '', fields.get('password') ?? '')
}

/** The headers for a host's Git credential (`git credential fill`) on its forge's REST API. */
export function gitCredentialHeaders(forge: string, username: string, password: string): Record<string, string> {
  if (!password) return {}
  // GitLab's REST API takes no Basic auth. A personal, project or group access token, or an OAuth token (username
  // `oauth2`), goes as Bearer, where `PRIVATE-TOKEN` would refuse the OAuth one. A CI job token (username
  // `gitlab-ci-token`) goes in GitLab's own `JOB-TOKEN` header. GitLab takes it on a few endpoints only, and not for
  // posting merge request notes, so a reviewer that posts its verdict needs one of the access tokens.
  if (forge === 'gitlab' && username === 'gitlab-ci-token') return { 'job-token': password }
  if (forge === 'gitee' || forge === 'gitlab') return { authorization: `Bearer ${password}` }
  return username
    ? { authorization: `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}` }
    : { authorization: `token ${password}` }
}

/** The first of these that is a non-empty string, lower-cased: Gitea sends "" for a commit it does not know. */
export function giteaInlineCommitId(...candidates: unknown[]): string | null {
  for (const candidate of candidates) if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim().toLowerCase()
  return null
}

function matchesConfiguredEnvOrigin(
  endpoint: Pick<ParsedForgeEndpoint, 'protocol' | 'httpOrigin' | 'host'>,
  envVarNames: readonly string[],
): boolean {
  const targetOrigin = endpoint.httpOrigin.toLowerCase()
  for (const name of envVarNames) {
    const raw = process.env[name]?.trim() ?? ''
    if (!raw) continue
    if (/^https?:\/\//i.test(raw)) {
      try {
        if (new URL(raw).origin.toLowerCase() === targetOrigin) return true
      } catch {
        // Malformed URL cannot match.
      }
      continue
    }
    const cleaned = raw.replace(/^\/+|\/+$/g, '')
    if (!cleaned || /[\s/@\\]/.test(cleaned)) continue
    try {
      if (new URL(`${endpoint.protocol}://${cleaned}`).origin.toLowerCase() === targetOrigin) return true
    } catch {
      // Malformed host[:port] cannot match.
    }
  }
  return false
}

function readOriginBoundEnvCredentials(
  endpoint: Pick<ParsedForgeEndpoint, 'forge' | 'protocol' | 'httpOrigin' | 'host'>,
): Record<string, string> {
  if (endpoint.forge === 'gitee') {
    const token = process.env.GITEE_TOKEN?.trim()
    return token && endpoint.httpOrigin === 'https://gitee.com' ? { authorization: `Bearer ${token}` } : {}
  }
  if (endpoint.forge === 'gitea') {
    const giteaTok = (process.env.GITEA_TOKEN || '').trim()
    if (giteaTok && matchesConfiguredEnvOrigin(endpoint, ['GITEA_URL', 'GITEA_HOST'])) {
      return { authorization: `token ${giteaTok}` }
    }
    const forgejoTok = (process.env.FORGEJO_TOKEN || '').trim()
    if (forgejoTok && matchesConfiguredEnvOrigin(endpoint, ['FORGEJO_URL', 'FORGEJO_HOST'])) {
      return { authorization: `token ${forgejoTok}` }
    }
    return {}
  }
  if (endpoint.forge === 'gitlab') {
    const gitlabTok = (process.env.GITLAB_TOKEN || '').trim()
    if (gitlabTok && matchesConfiguredEnvOrigin(endpoint, ['GITLAB_URL', 'GITLAB_HOST'])) {
      return { 'private-token': gitlabTok }
    }
    return {}
  }
  return {}
}

export async function readCredentialsViaGit(
  runner: GitRunner | null,
  cwd: string,
  endpoint: Pick<ParsedForgeEndpoint, 'forge' | 'protocol' | 'host' | 'hostname' | 'httpOrigin'>,
): Promise<Record<string, string>> {
  // 1. Only use an environment token when that specific token's own origin/host env var matches this destination.
  const envHeaders = readOriginBoundEnvCredentials(endpoint)
  if (Object.keys(envHeaders).length > 0) {
    return envHeaders
  }
  // 2. Otherwise use the destination's host-scoped Git credential (`git credential fill`), or fall back to an unauthenticated request.
  return await readHostBoundGitCredentials(runner, cwd, endpoint)
}

async function safeForgeFetchResponse(httpOrigin: string, apiPath: string, authHeaders: Record<string, string>, timeoutMs = 25_000): Promise<{ data: unknown; headers: Headers }> {
  const url = new URL(apiPath, `${httpOrigin}/`)
  if (url.origin.toLowerCase() !== httpOrigin.toLowerCase()) {
    throw new Error('Forge path escaped configured origin')
  }
  const res = await fetch(url, {
    method: 'GET',
    headers: { accept: 'application/json', ...authHeaders },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Refusing HTTP ${res.status} redirect from ${httpOrigin}`)
  }
  if (!res.ok) {
    throw new Error(`Forge GET ${url.pathname} failed (${res.status})`)
  }
  const text = await res.text()
  return {
    data: text.trim() ? JSON.parse(text) : null,
    headers: res.headers,
  }
}

async function safeForgeGetJson(httpOrigin: string, apiPath: string, authHeaders: Record<string, string>, timeoutMs = 25_000): Promise<unknown> {
  return (await safeForgeFetchResponse(httpOrigin, apiPath, authHeaders, timeoutMs)).data
}

function parseNextPageFromHeaders(
  headers: Headers,
  httpOrigin: string,
  totalLoaded: number,
  currentPageCount: number,
  requestedPageSize: number,
): { hasMore: boolean; nextPath?: string; nextPage?: number } {
  const linkHeader = headers.get('link')
  if (linkHeader !== null) {
    const linkPattern = /<([^>]+)>([^,]*)/g
    let match: RegExpExecArray | null
    while ((match = linkPattern.exec(linkHeader)) !== null) {
      const target = match[1]!.trim()
      const params = match[2]!
      const relMatch = /;\s*rel=(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(params)
      const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase().split(/\s+/)
      if (relTokens.includes('next')) {
        const parsedNext = new URL(target, `${httpOrigin}/`)
        if (parsedNext.origin.toLowerCase() !== httpOrigin.toLowerCase()) {
          throw new Error(`Refusing cross-origin pagination Link target (${parsedNext.origin}) from ${httpOrigin}`)
        }
        return { hasMore: true, nextPath: `${parsedNext.pathname}${parsedNext.search}` }
      }
    }
    return { hasMore: false }
  }
  if (headers.has('x-next-page')) {
    const rawNext = headers.get('x-next-page')?.trim() ?? ''
    if (/^[1-9]\d*$/.test(rawNext)) {
      return { hasMore: true, nextPage: Number(rawNext) }
    }
    return { hasMore: false }
  }
  if (headers.has('x-hasmore')) {
    return { hasMore: headers.get('x-hasmore')?.trim().toLowerCase() === 'true' }
  }
  if (headers.has('x-total-count')) {
    const rawTotal = headers.get('x-total-count')?.trim() ?? ''
    if (/^\d+$/.test(rawTotal)) {
      return { hasMore: totalLoaded < Number(rawTotal) }
    }
  }
  return { hasMore: currentPageCount >= requestedPageSize }
}

async function safeForgePaginateArray(
  httpOrigin: string,
  basePath: string,
  authHeaders: Record<string, string>,
  forge: 'gitee' | 'gitea' | 'gitlab',
  maxPages = 50,
): Promise<unknown[]> {
  const results: unknown[] = []
  const requestedPageSize = forge === 'gitlab' ? 100 : 50
  let nextExplicitPath: string | undefined
  let nextPageNum = 1
  for (let pageCount = 1; ; pageCount += 1) {
    const sep = basePath.includes('?') ? '&' : '?'
    const defaultPageParam = `${forge === 'gitea' ? 'limit' : 'per_page'}=${requestedPageSize}&page=${nextPageNum}`
    const requestPath = nextExplicitPath ?? `${basePath}${sep}${defaultPageParam}`
    const { data, headers } = await safeForgeFetchResponse(httpOrigin, requestPath, authHeaders)
    if (!Array.isArray(data) && forge === 'gitee') throw new Error('Gitee returned invalid PR comment evidence.')
    if (!Array.isArray(data) || data.length === 0) break
    results.push(...data)
    const nextInfo = parseNextPageFromHeaders(headers, httpOrigin, results.length, data.length, requestedPageSize)
    if (!nextInfo.hasMore) break
    if (pageCount >= maxPages) {
      throw new Error(`Forge pagination exceeded safety cap (${maxPages} pages) on ${basePath}; refusing incomplete PR evidence`)
    }
    nextExplicitPath = nextInfo.nextPath
    nextPageNum = nextInfo.nextPage ?? (nextPageNum + 1)
  }
  return results
}

async function probeVersionEndpoint(
  httpOrigin: string,
  apiPath: string,
  authHeaders: Record<string, string>,
  timeoutMs = 6_000,
): Promise<{ status: 'matched' } | { status: 'absent' } | { status: 'error'; reason: string; httpStatus?: number }> {
  let res: Response
  try {
    const url = new URL(apiPath, `${httpOrigin}/`)
    res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...authHeaders },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) }
  }
  if (res.status >= 300 && res.status < 400) {
    return { status: 'error', reason: `HTTP ${res.status} redirect on ${apiPath}`, httpStatus: res.status }
  }
  if (res.status === 404 || res.status === 405 || res.status === 410 || res.status === 501) {
    return { status: 'absent' }
  }
  if (!res.ok) {
    return { status: 'error', reason: `HTTP ${res.status} on ${apiPath}`, httpStatus: res.status }
  }
  const text = await res.text().catch(() => '')
  try {
    const parsed = text.trim() ? JSON.parse(text) : null
    if (parsed && typeof parsed === 'object' && typeof (parsed as { version?: unknown }).version === 'string' && (parsed as { version: string }).version.trim() !== '') {
      return { status: 'matched' }
    }
  } catch {
    // Non-JSON 200 (e.g. HTML web UI catch-all) indicates this API route is not present.
  }
  return { status: 'absent' }
}

async function probeGitHubEnterpriseEndpoint(
  httpOrigin: string,
  timeoutMs = 6_000,
): Promise<{ status: 'matched' } | { status: 'absent' } | { status: 'error'; reason: string }> {
  // Forge discovery MUST stay unauthenticated so global credentials are never sent to an unverified host.
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
  }
  let res: Response
  try {
    const url = new URL('/api/v3/meta', `${httpOrigin}/`)
    res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) }
  }
  if (res.headers.has('x-github-enterprise-version') || res.headers.has('x-github-request-id')) {
    return { status: 'matched' }
  }
  if (res.status >= 300 && res.status < 400) {
    return { status: 'error', reason: `HTTP ${res.status} redirect on /api/v3/meta` }
  }
  if (res.status === 404 || res.status === 405 || res.status === 410 || res.status === 501) {
    return { status: 'absent' }
  }
  if (!res.ok) {
    return { status: 'error', reason: `HTTP ${res.status} on /api/v3/meta` }
  }
  const text = await res.text().catch(() => '')
  try {
    const parsed = text.trim() ? JSON.parse(text) : null
    if (
      parsed
      && typeof parsed === 'object'
      && ('verifiable_password_authentication' in parsed || 'installed_version' in parsed)
    ) {
      return { status: 'matched' }
    }
  } catch {
    // Non-JSON 200 (e.g. HTML catch-all) indicates this API route is not GitHub Enterprise.
  }
  return { status: 'absent' }
}

export function ghConfigMayKnowHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (
    !lower
    || lower === 'localhost'
    || lower === '127.0.0.1'
    || lower === '::1'
    || lower === '[::1]'
    || /^\d+\.\d+\.\d+\.\d+$/.test(lower)
  ) {
    return false
  }
  // Only host-bound gh configuration (`GH_HOST` or `hosts.yml`) admits a host to `gh auth status`;
  // global `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` is used only AFTER host-pinned `/api/v3/meta` confirmation.
  if (process.env.GH_HOST?.trim().toLowerCase() === lower) return true
  const candidates = [
    process.env.GH_CONFIG_DIR ? join(process.env.GH_CONFIG_DIR, 'hosts.yml') : null,
    process.env.APPDATA ? join(process.env.APPDATA, 'GitHub CLI', 'hosts.yml') : null,
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'gh', 'hosts.yml') : null,
    join(homedir(), '.config', 'gh', 'hosts.yml'),
  ].filter((p): p is string => Boolean(p))
  for (const file of candidates) {
    try {
      if (existsSync(file) && readFileSync(file, 'utf8').toLowerCase().includes(lower)) {
        return true
      }
    } catch {
      // Ignore unreadable config candidate.
    }
  }
  return false
}

/**
 * Builds the child environment for spawning `gh` against a GitHub Enterprise hostname.
 * Ambient `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` are forwarded ONLY when explicitly bound to `hostname`
 * via `GH_HOST`; for any other host they are stripped so `gh` uses only host-scoped `hosts.yml` credentials and
 * never leaks one Enterprise server's token to another.
 */
export function ghEnterpriseChildEnv(hostname: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }
  const configuredHost = baseEnv.GH_HOST?.trim().toLowerCase() ?? ''
  if (!configuredHost || configuredHost !== hostname.toLowerCase()) {
    for (const key of Object.keys(childEnv)) {
      if (/^(?:GH|GITHUB)_ENTERPRISE_TOKEN$/i.test(key)) {
        delete childEnv[key]
      }
    }
  }
  return childEnv
}

function checkGhEnterpriseAuth(hostname: string, protocol: 'http' | 'https' = 'https'): Promise<boolean> {
  if (protocol === 'http' || !ghConfigMayKnowHost(hostname)) {
    return Promise.resolve(false)
  }
  return new Promise((resolveAuth) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      resolveAuth(ok)
    }
    const child = execFile(
      linuxTools ? linuxTools.gh ?? '/nonexistent/gh' : 'gh',
      ['auth', 'status', '--hostname', hostname],
      {
        ...(linuxTools ? { cwd: '/' } : {}), env: ghEnterpriseChildEnv(hostname),
        windowsHide: true,
        timeout: 6_000,
      },
      (err) => finish(!err),
    )
    const hardTimer = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      try { child.kill('SIGKILL') } catch {}
      finish(false)
    }, 7_000)
    hardTimer.unref?.()
    child.stdin?.end()
  })
}

/**
 * The items of a paged `gh api --paginate --slurp` read. `--slurp` answers an array of pages, each page the array one
 * request returned, so the items are one level down. A result that is already a list of items is returned as it is.
 */
export function ghPagedItems(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.every((page) => Array.isArray(page)) ? value.flat() : value
}

// Ubuntu ships gh versions without --slurp. Each Linux invocation returns
// one JSON array, so no page boundaries have to be inferred from CLI output.
export async function linuxGithubPages(apiPath: string, read: (path: string) => Promise<unknown>) {
  const items: unknown[] = []
  let bytes = 0
  for (let page = 1; page <= 100; page++) {
    const batch = await read(apiPath + '&page=' + page)
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub page.')
    bytes += Buffer.byteLength(JSON.stringify(batch))
    if (bytes > 16 * 1024 * 1024) throw new Error('GitHub response exceeds the review limit.')
    items.push(...batch)
    if (batch.length < 100) return items
  }
  throw new Error('GitHub pagination limit reached.')
}

export interface GithubReadMeter { calls: number; rateLimited: boolean }

async function runGhEnterpriseJson(hostname: string, apiPath: string, paginate = false, meter?: GithubReadMeter): Promise<unknown> {
  if (linuxTools && paginate) return linuxGithubPages(apiPath, path => runGhEnterpriseJson(hostname, path, false, meter))
  if (meter) meter.calls++
  const args = ['api', '--hostname', hostname, ...(paginate ? ['--paginate', '--slurp'] : []), apiPath]
  const { stdout } = await runGithubRead(linuxTools ? linuxTools.gh ?? '/nonexistent/gh' : 'gh', args, {
    ...(linuxTools ? { cwd: '/' } : {}),
    env: ghEnterpriseChildEnv(hostname), windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, closeStdin: true,
  }).catch((error: ExecException) => {
    if (meter && readFailure(String(error.stderr ?? '')).rateLimited) meter.rateLimited = true
    throw new Error(String(error.stderr || error.message).trim())
  })
  const parsed = stdout.trim() ? JSON.parse(stdout) : null
  return paginate && Array.isArray(parsed) ? parsed.flat() : parsed
}

/**
 * Resolves a `'probe'` self-hosted endpoint into a positively verified forge (`'gitea'`, `'github'` for GitHub Enterprise,
 * or `'gitlab'`), returning `null` when the host is an unknown or unauthenticated forge so Desktop falls back to seat receipts.
 */
export async function resolveVerifiedForgeKind(options: {
  endpoint: ParsedForgeEndpoint
  projectCwd: string
  runner: GitRunner | null
}): Promise<(ParsedForgeEndpoint & { forge: SupportedForge }) | null> {
  const { endpoint, projectCwd, runner } = options
  if (endpoint.forge !== 'probe') {
    return { ...endpoint, forge: endpoint.forge }
  }
  const cached = probedOriginKinds.get(endpoint.httpOrigin)
  if (cached) {
    return cached === 'unsupported' ? null : { ...endpoint, forge: cached }
  }

  const probeErrors: string[] = []

  // First probe is always unauthenticated so process-wide env tokens never reach unverified hosts.
  // On 401/403 (e.g. Gitea REQUIRE_SIGNIN_VIEW or private GitLab), retry ONLY with host-bound `git credential fill` credentials.
  let giteaProbe = await probeVersionEndpoint(endpoint.httpOrigin, '/api/v1/version', {}, 6_000)
  if (giteaProbe.status === 'error' && (giteaProbe.httpStatus === 401 || giteaProbe.httpStatus === 403)) {
    const hostBoundGiteaAuth = await readHostBoundGitCredentials(runner, projectCwd, { ...endpoint, forge: 'gitea' })
    if (Object.keys(hostBoundGiteaAuth).length > 0) {
      giteaProbe = await probeVersionEndpoint(endpoint.httpOrigin, '/api/v1/version', hostBoundGiteaAuth, 6_000)
    }
  }
  if (giteaProbe.status === 'matched') {
    probedOriginKinds.set(endpoint.httpOrigin, 'gitea')
    return { ...endpoint, forge: 'gitea' }
  }
  if (giteaProbe.status === 'error') {
    probeErrors.push(`Gitea probe failed (${giteaProbe.reason})`)
  }

  const gheProbe = await probeGitHubEnterpriseEndpoint(endpoint.httpOrigin, 6_000)
  if (gheProbe.status === 'matched') {
    probedOriginKinds.set(endpoint.httpOrigin, 'github')
    return { ...endpoint, forge: 'github' }
  }
  if (gheProbe.status === 'error') {
    probeErrors.push(`GitHub Enterprise probe failed (${gheProbe.reason})`)
  }
  if (await checkGhEnterpriseAuth(endpoint.hostname, endpoint.protocol)) {
    probedOriginKinds.set(endpoint.httpOrigin, 'github')
    return { ...endpoint, forge: 'github' }
  }

  let gitlabProbe = await probeVersionEndpoint(endpoint.httpOrigin, '/api/v4/version', {}, 6_000)
  if (gitlabProbe.status === 'error' && (gitlabProbe.httpStatus === 401 || gitlabProbe.httpStatus === 403)) {
    const hostBoundGitlabAuth = await readHostBoundGitCredentials(runner, projectCwd, { ...endpoint, forge: 'gitlab' })
    if (Object.keys(hostBoundGitlabAuth).length > 0) {
      gitlabProbe = await probeVersionEndpoint(endpoint.httpOrigin, '/api/v4/version', hostBoundGitlabAuth, 6_000)
    }
  }
  if (gitlabProbe.status === 'matched') {
    probedOriginKinds.set(endpoint.httpOrigin, 'gitlab')
    return { ...endpoint, forge: 'gitlab' }
  }
  if (gitlabProbe.status === 'error') {
    probeErrors.push(`GitLab probe failed (${gitlabProbe.reason})`)
  }

  // Never cache or classify as unsupported when any probe failed transiently or due to auth/server errors!
  if (probeErrors.length > 0) {
    throw new Error(`Could not verify forge type for ${endpoint.httpOrigin}: ${probeErrors.join('; ')}`)
  }

  probedOriginKinds.set(endpoint.httpOrigin, 'unsupported')
  return null
}

/** The generic v1 version check also matches compatible servers such as Forgejo. */
export async function isVerifiedGitea(endpoint: ParsedForgeEndpoint, projectCwd: string, runner: GitRunner | null): Promise<boolean> {
  const auth = await readCredentialsViaGit(runner, projectCwd, endpoint)
  const api = await safeForgeGetJson(endpoint.httpOrigin, '/swagger.v1.json', auth, 6_000)
    .catch(() => null) as { info?: { title?: unknown } } | null
  if (typeof api?.info?.title === 'string') return api.info.title.trim().toLowerCase() === 'gitea api'
  const node = await safeForgeGetJson(endpoint.httpOrigin, '/api/v1/nodeinfo', auth, 6_000)
    .catch(() => null) as { software?: { name?: unknown } } | null
  return typeof node?.software?.name === 'string' && node.software.name.toLowerCase() === 'gitea'
}

export async function linuxDeliveryActor(endpoint: ParsedForgeEndpoint & { forge: SupportedForge }, runner: GitRunner) {
  const user = (endpoint.forge === 'github'
    ? await runGhEnterpriseJson(endpoint.hostname, 'user')
    : await safeForgeGetJson(endpoint.httpOrigin, endpoint.forge === 'gitee' ? '/api/v5/user' : '/api/v1/user',
      await readCredentialsViaGit(runner, '/', endpoint))) as { id?: number } | null
  return user?.id && Number.isSafeInteger(user.id) && user.id > 0 ? user.id : null
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

type PullRef = { sha?: string; ref?: string; repo?: { id?: number; full_name?: string } | null }

function pullIdentity(pull: Record<string, unknown>, head: PullRef, base: PullRef): NonNullable<ForgePullEvidenceSnapshot['pull']> {
  const user = pull.user as { id?: number } | undefined
  return {
    number: Number(pull.number),
    authorId: user?.id ?? null,
    headRef: typeof head.ref === 'string' ? head.ref : '',
    baseRef: typeof base.ref === 'string' ? base.ref : '',
    headRepo: typeof head.repo?.full_name === 'string' ? head.repo.full_name : '',
    baseRepo: typeof base.repo?.full_name === 'string' ? base.repo.full_name : '',
  }
}

// Untrusted Linux prompt context only. Keep these fields out of receipt text and PR identity.
function reviewContext(pull: Record<string, unknown>) {
  if (!linuxTools) return {}
  const bounded = (value: unknown, limit: number) => typeof value !== 'string' ? ''
    : value.length <= limit ? value : value.slice(0, limit) + '\n[Truncated. Report this coverage gap.]'
  return { reviewContext: { title: bounded(pull.title, 1024), description: bounded(pull.body ?? pull.description, 256 * 1024) } }
}

function inlineLocation(comment: Record<string, unknown>) {
  if (!linuxTools) return {}
  const location: Record<string, string | number> = {}
  for (const key of ['path', 'side', 'start_side', 'old_path', 'new_path', 'line', 'original_line', 'start_line',
    'position', 'original_position', 'old_line', 'new_line', 'old_position', 'new_position', 'diff_position_id']) {
    const value = comment[key]
    if (typeof value === 'string') location[key] = value.slice(0, 4096)
    else if (typeof value === 'number' && Number.isSafeInteger(value)) location[key] = value
  }
  return { location }
}

export async function fetchForgePullEvidence(options: {
  endpoint: ParsedForgeEndpoint & { forge: SupportedForge }
  userDataDir: string
  projectCwd: string
  runner: GitRunner | null
  metadataOnly?: boolean
  liveBranchTips?: boolean
  githubMeter?: GithubReadMeter | undefined
}): Promise<ForgePullEvidenceSnapshot> {
  const { endpoint, userDataDir, projectCwd, runner, metadataOnly, liveBranchTips } = options

  // Optional deterministic test override hook for local offline Electron E2E runs (`COPILOT_DESKTOP_TEST_FORGE_EVIDENCE_FILE`).
  const testEvidenceFile = process.env.COPILOT_DESKTOP_TEST_FORGE_EVIDENCE_FILE
  if (!linuxTools && testEvidenceFile) {
    const { readFile } = await import('node:fs/promises')
    const raw = JSON.parse(await readFile(testEvidenceFile, 'utf8')) as ForgePullEvidenceSnapshot
    return raw
  }

  if (endpoint.forge === 'github') {
    const root = `repos/${endpoint.repoPath}/pulls/${endpoint.prNumber}`
    let pullRaw: Record<string, unknown>
    let meRaw: { id?: number; login?: string } | null
    let reviewsRaw: unknown[]
    let inlineRaw: unknown[]
    let issueRaw: unknown[]
    if (linuxTools && !linuxTools.gh) throw new Error('Missing Linux gh.')
    let get: (path: string) => Promise<unknown>
    if (endpoint.hostname === 'github.com' && !linuxTools) {
      const api = await githubCliApi(userDataDir)
      get = api
      ;[pullRaw, meRaw, reviewsRaw, inlineRaw, issueRaw] = await Promise.all([
        api(root) as Promise<Record<string, unknown>>,
        api('user').catch(() => null) as Promise<{ id?: number; login?: string } | null>,
        metadataOnly ? [] : api(`${root}/reviews?per_page=100`, true).then(ghPagedItems),
        metadataOnly ? [] : api(`${root}/comments?per_page=100`, true).then(ghPagedItems),
        metadataOnly ? [] : api(`repos/${endpoint.repoPath}/issues/${endpoint.prNumber}/comments?per_page=100`, true).then(ghPagedItems),
      ])
    } else {
      const meter = options.githubMeter
      get = path => runGhEnterpriseJson(endpoint.hostname, path, false, meter)
      const reads = [
        runGhEnterpriseJson(endpoint.hostname, root, false, meter) as Promise<Record<string, unknown>>,
        runGhEnterpriseJson(endpoint.hostname, 'user', false, meter).catch(() => null) as Promise<{ id?: number; login?: string } | null>,
        metadataOnly ? [] : runGhEnterpriseJson(endpoint.hostname, `${root}/reviews?per_page=100`, true, meter) as Promise<unknown[]>,
        metadataOnly ? [] : runGhEnterpriseJson(endpoint.hostname, `${root}/comments?per_page=100`, true, meter) as Promise<unknown[]>,
        metadataOnly ? [] : runGhEnterpriseJson(endpoint.hostname, `repos/${endpoint.repoPath}/issues/${endpoint.prNumber}/comments?per_page=100`, true, meter) as Promise<unknown[]>,
      ] as const
      // Finish counting concurrent pages and rate-limit failures even if a sibling read fails first.
      if (meter) await Promise.allSettled(reads)
      ;[pullRaw, meRaw, reviewsRaw, inlineRaw, issueRaw] = await Promise.all(reads)
    }
    const headObj = (pullRaw.head ?? {}) as PullRef
    const baseObj = (pullRaw.base ?? {}) as PullRef
    const items: ForgeEvidenceItem[] = []
    for (const r of Array.isArray(reviewsRaw) ? reviewsRaw : []) {
      const rec = r as Record<string, unknown>
      const user = (rec.user ?? {}) as { id?: number; login?: string }
      items.push({
        kind: 'review',
        id: Number(rec.id),
        state: typeof rec.state === 'string' ? rec.state.toUpperCase() : 'COMMENTED',
        user: user.login ?? '',
        userId: user.id ?? null,
        body: typeof rec.body === 'string' ? rec.body : '',
        commitId: typeof rec.commit_id === 'string' ? rec.commit_id.toLowerCase() : null,
        createdAtMs: parseTimestampMs(rec.submitted_at),
      })
    }
    for (const c of Array.isArray(inlineRaw) ? inlineRaw : []) {
      const rec = c as Record<string, unknown>
      const user = (rec.user ?? {}) as { id?: number; login?: string }
      const parentReviewId = typeof rec.pull_request_review_id === 'number' ? rec.pull_request_review_id : undefined
      items.push({
        kind: 'inline',
        ...inlineLocation(rec),
        id: Number(rec.id),
        ...(parentReviewId !== undefined ? { parentReviewId } : {}),
        user: user.login ?? '',
        userId: user.id ?? null,
        body: typeof rec.body === 'string' ? rec.body : '',
        commitId: typeof rec.original_commit_id === 'string' ? rec.original_commit_id.toLowerCase() : null,
        createdAtMs: parseTimestampMs(rec.updated_at ?? rec.created_at),
      })
    }
    for (const c of Array.isArray(issueRaw) ? issueRaw : []) {
      const rec = c as Record<string, unknown>
      const user = (rec.user ?? {}) as { id?: number; login?: string }
      items.push({
        kind: 'issue',
        id: Number(rec.id),
        user: user.login ?? '',
        userId: user.id ?? null,
        body: typeof rec.body === 'string' ? rec.body : '',
        commitId: null,
        createdAtMs: parseTimestampMs(rec.updated_at ?? rec.created_at),
      })
    }
    const tips = liveBranchTips && pullRaw.state === 'open' && !pullRaw.merged
      ? await readLiveRevision(endpoint, pullRaw, get) : null
    return {
      forge: 'github',
      ...reviewContext(pullRaw),
      open: pullRaw.state === 'open' && !pullRaw.merged,
      merged: Boolean(pullRaw.merged),
      head: tips?.head ?? String(headObj.sha ?? '').toLowerCase(),
      base: tips?.base ?? String(baseObj.sha ?? '').toLowerCase(),
      ...(tips && { reportedBase: tips.reportedBase, mergeable: tips.mergeable }),
      sameRepo: Number.isSafeInteger(baseObj.repo?.id) && baseObj.repo?.id === headObj.repo?.id,
      actorId: meRaw?.id ?? null,
      actorLogin: meRaw?.login ?? null,
      items,
      pull: pullIdentity(pullRaw, headObj, baseObj),
    }
  }

  const authHeaders = await readCredentialsViaGit(runner, projectCwd, endpoint)
  const get = (path: string) => safeForgeGetJson(endpoint.httpOrigin, path, authHeaders)
  if (endpoint.forge === 'gitee') {
    const pullApi = `/api/v5/repos/${endpoint.repoPath}/pulls/${endpoint.prNumber}`
    const [pullRaw, meRaw, comments] = await Promise.all([
      safeForgeGetJson(endpoint.httpOrigin, pullApi, authHeaders) as Promise<Record<string, unknown>>,
      safeForgeGetJson(endpoint.httpOrigin, '/api/v5/user', authHeaders).catch(() => null) as Promise<{ id?: number; login?: string } | null>,
      metadataOnly ? [] : safeForgePaginateArray(endpoint.httpOrigin, `${pullApi}/comments`, authHeaders, 'gitee'),
    ])
    const head = (pullRaw.head ?? {}) as PullRef
    const base = (pullRaw.base ?? {}) as PullRef
    const items = comments.map((comment): ForgeEvidenceItem => {
      const item = comment as Record<string, unknown>
      const user = item.user as { id?: number; login?: string } | undefined
      const inline = Boolean(item.path) || item.diff_position_id != null
      const commit = item.original_commit_id || item.commit_id
      return {
        kind: inline ? 'inline' : 'issue',
        ...(inline ? inlineLocation(item) : {}),
        id: Number(item.id),
        user: user?.login ?? '',
        userId: user?.id ?? null,
        body: typeof item.body === 'string' ? item.body : '',
        commitId: inline && typeof commit === 'string' ? commit.toLowerCase() : null,
        createdAtMs: parseTimestampMs(item.updated_at ?? item.created_at),
      }
    })
    const merged = Boolean(pullRaw.merged_at) || pullRaw.state === 'merged'
    const tips = liveBranchTips && pullRaw.state === 'open' && !merged ? await readLiveRevision(endpoint, pullRaw, get) : null
    return {
      forge: 'gitee',
      ...reviewContext(pullRaw),
      open: pullRaw.state === 'open' && !merged,
      merged,
      head: tips?.head ?? String(head.sha ?? '').toLowerCase(),
      base: tips?.base ?? String(base.sha ?? '').toLowerCase(),
      ...(tips && { reportedBase: tips.reportedBase, mergeable: tips.mergeable }),
      sameRepo: Number.isSafeInteger(base.repo?.id) && base.repo?.id === head.repo?.id,
      actorId: meRaw?.id ?? null,
      actorLogin: meRaw?.login ?? null,
      items,
      pull: pullIdentity(pullRaw, head, base),
    }
  }
  if (endpoint.forge === 'gitea') {
    const repoApi = `/api/v1/repos/${endpoint.repoPath}`
    const [pullRaw, meRaw, reviewsRaw, issueRaw] = await Promise.all([
      safeForgeGetJson(endpoint.httpOrigin, `${repoApi}/pulls/${endpoint.prNumber}`, authHeaders) as Promise<Record<string, unknown>>,
      safeForgeGetJson(endpoint.httpOrigin, '/api/v1/user', authHeaders).catch(() => null) as Promise<{ id?: number; login?: string } | null>,
      metadataOnly ? [] : safeForgePaginateArray(endpoint.httpOrigin, `${repoApi}/pulls/${endpoint.prNumber}/reviews`, authHeaders, 'gitea'),
      metadataOnly ? [] : safeForgePaginateArray(endpoint.httpOrigin, `${repoApi}/issues/${endpoint.prNumber}/comments`, authHeaders, 'gitea'),
    ])
    const headObj = (pullRaw.head ?? {}) as PullRef
    const baseObj = (pullRaw.base ?? {}) as PullRef
    const items: ForgeEvidenceItem[] = []
    const seenInlineIds = new Set<number>()
    for (const r of reviewsRaw) {
      const rec = r as Record<string, unknown>
      const reviewId = Number(rec.id)
      const user = (rec.user ?? {}) as { id?: number; login?: string }
      const rawState = String(rec.state ?? '').toUpperCase()
      const reviewCommitId = typeof rec.commit_id === 'string' ? rec.commit_id.toLowerCase() : null
      items.push({
        kind: 'review',
        id: reviewId,
        // Gitea keeps a dismissed review's state and only sets `dismissed`.
        state: rec.dismissed === true ? 'DISMISSED' : rawState === 'APPROVED' ? 'APPROVED' : rawState === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED',
        user: user.login ?? '',
        userId: user.id ?? null,
        body: typeof rec.body === 'string' ? rec.body : '',
        commitId: reviewCommitId,
        createdAtMs: parseTimestampMs(rec.updated_at ?? rec.submitted_at),
      })
      if (Number.isSafeInteger(reviewId) && reviewId > 0) {
        const countField = rec.comments_count ?? rec.pull_comments_count
        const shouldFetchInline = countField === undefined ? true : Number(countField) > 0
        if (shouldFetchInline) {
          // Gitea answers this endpoint with every comment at once and ignores page and limit, so it is read once.
          const inlineRaw = await safeForgeGetJson(
            endpoint.httpOrigin,
            `${repoApi}/pulls/${endpoint.prNumber}/reviews/${reviewId}/comments`,
            authHeaders,
          )
          if (!Array.isArray(inlineRaw)) throw new Error('Gitea returned invalid PR review comment evidence.')
          for (const c of inlineRaw) {
            const cRec = c as Record<string, unknown>
            const cId = Number(cRec.id)
            if (seenInlineIds.has(cId)) continue
            seenInlineIds.add(cId)
            const cUser = (cRec.user ?? {}) as { id?: number; login?: string }
            items.push({
              kind: 'inline',
              ...inlineLocation(cRec),
              id: cId,
              parentReviewId: reviewId,
              user: cUser.login ?? '',
              userId: cUser.id ?? null,
              body: typeof cRec.body === 'string' ? cRec.body : '',
              // Gitea fills `original_commit_id` from a field its review comments never set (so it is ""), and the
              // comment's own `commit_id` can be the commit that last touched the line: the review's revision comes first.
              commitId: giteaInlineCommitId(cRec.original_commit_id, reviewCommitId, cRec.commit_id),
              createdAtMs: parseTimestampMs(cRec.updated_at ?? cRec.created_at),
            })
          }
        }
      }
    }
    for (const c of issueRaw) {
      const rec = c as Record<string, unknown>
      const user = (rec.user ?? {}) as { id?: number; login?: string }
      items.push({
        kind: 'issue',
        id: Number(rec.id),
        user: user.login ?? '',
        userId: user.id ?? null,
        body: typeof rec.body === 'string' ? rec.body : '',
        commitId: null,
        createdAtMs: parseTimestampMs(rec.updated_at ?? rec.created_at),
      })
    }
    const tips = liveBranchTips && pullRaw.state === 'open' && !pullRaw.merged
      ? await readLiveRevision(endpoint, pullRaw, get) : null
    return {
      forge: 'gitea',
      ...reviewContext(pullRaw),
      open: String(pullRaw.state ?? '').toLowerCase() === 'open' && !pullRaw.merged,
      merged: Boolean(pullRaw.merged),
      head: tips?.head ?? String(headObj.sha ?? '').toLowerCase(),
      base: tips?.base ?? String(baseObj.sha ?? '').toLowerCase(),
      ...(tips && { reportedBase: tips.reportedBase, mergeable: tips.mergeable }),
      sameRepo: Number.isSafeInteger(baseObj.repo?.id) && baseObj.repo?.id === headObj.repo?.id,
      actorId: meRaw?.id ?? null,
      actorLogin: meRaw?.login ?? null,
      items,
      pull: pullIdentity(pullRaw, headObj, baseObj),
    }
  }

  // GitLab REST v4
  const encodedProject = encodeURIComponent(endpoint.repoPath)
  const mrApi = `/api/v4/projects/${encodedProject}/merge_requests/${endpoint.prNumber}`
  const [mrRaw, meRaw, notesRaw] = await Promise.all([
    safeForgeGetJson(endpoint.httpOrigin, mrApi, authHeaders) as Promise<Record<string, unknown>>,
    safeForgeGetJson(endpoint.httpOrigin, '/api/v4/user', authHeaders).catch(() => null) as Promise<{ id?: number; username?: string } | null>,
    metadataOnly ? [] : safeForgePaginateArray(endpoint.httpOrigin, `${mrApi}/notes`, authHeaders, 'gitlab'),
  ])
  const diffRefs = (mrRaw.diff_refs ?? {}) as { head_sha?: string; base_sha?: string }
  const mrState = String(mrRaw.state ?? '').toLowerCase()
  const tips = mrState === 'opened' ? await readLiveRevision(endpoint, mrRaw, get) : null
  const items: ForgeEvidenceItem[] = []
  for (const n of notesRaw) {
    const rec = n as Record<string, unknown>
    if (rec.system) continue
    const author = (rec.author ?? {}) as { id?: number; username?: string }
    const pos = (rec.position ?? null) as { new_path?: string; head_sha?: string } | null
    items.push({
      kind: pos?.new_path ? 'inline' : 'issue',
      ...(pos ? inlineLocation(pos) : {}),
      id: Number(rec.id),
      user: author.username ?? '',
      userId: author.id ?? null,
      body: typeof rec.body === 'string' ? rec.body : '',
      commitId: typeof pos?.head_sha === 'string' ? pos.head_sha.toLowerCase() : null,
      createdAtMs: parseTimestampMs(rec.updated_at ?? rec.created_at),
    })
  }
  return {
    forge: 'gitlab',
    ...reviewContext(mrRaw),
    open: mrState === 'opened',
    merged: mrState === 'merged',
    head: tips?.head ?? String(diffRefs.head_sha ?? mrRaw.sha ?? '').toLowerCase(),
    base: tips?.base ?? String(diffRefs.base_sha ?? '').toLowerCase(),
    ...(tips && { mergeable: tips.mergeable }),
    sameRepo: Number.isSafeInteger(mrRaw.target_project_id) && mrRaw.target_project_id === mrRaw.source_project_id,
    actorId: meRaw?.id ?? null,
    actorLogin: meRaw?.username ?? null,
    pull: {
      number: Number(mrRaw.iid), authorId: null,
      headRef: String(mrRaw.source_branch ?? ''), baseRef: String(mrRaw.target_branch ?? ''),
      headRepo: endpoint.repoPath, baseRepo: endpoint.repoPath,
    },
    items,
  }
}

export function hasAffirmativeFindingLabel(body: string): boolean {
  const unquoted = body
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
  return FINDING_LABEL_LINE_RE.test(unquoted) || FINDING_BOLD_RE.test(unquoted)
}

export function isItemExplicitApproval(item: ForgeEvidenceItem, head: string, base: string, baseMovedInGroup: boolean): boolean {
  if (!SHA_RE.test(head) || !SHA_RE.test(base)) return false
  // Draft and dismissed reviews approve nothing, whatever their body says.
  if (item.kind === 'review' && (item.state === 'DISMISSED' || item.state === 'PENDING')) return false
  const raw = item.body.trim()
  const unquotedLines = raw
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('>'))
  const unquoted = unquotedLines.join('\n').trim()
  if (hasAffirmativeFindingLabel(unquoted)) return false

  const baseMatch = REVIEWED_BASE_RE.exec(unquoted)
  if (baseMatch && baseMatch[1]!.toLowerCase() !== base.toLowerCase()) return false

  if (item.kind === 'review' && item.state === 'APPROVED' && item.commitId === head.toLowerCase()) {
    if (baseMovedInGroup && (!baseMatch || baseMatch[1]!.toLowerCase() !== base.toLowerCase())) return false
    return true
  }

  if (!unquoted) return false
  const firstNonEmpty = unquotedLines.find((line) => line.trim() !== '')?.trim() ?? ''
  const headMatch = EXPLICIT_APPROVAL_FIRST_LINE_RE.exec(firstNonEmpty)
  if (!headMatch || headMatch[1]!.toLowerCase() !== head.toLowerCase()) return false
  if (baseMovedInGroup && (!baseMatch || baseMatch[1]!.toLowerCase() !== base.toLowerCase())) return false
  return true
}

/** A reviewer may explain why they stopped without submitting a verdict. Only expose the fact of the post. */
export function hasReviewExplanation(
  snapshot: ForgePullEvidenceSnapshot, round: { head: string; base: string; marker: string },
  seat: { tag: string; roundStartedAt: number },
): boolean {
  return snapshot.items.some(item => {
    if (item.kind !== 'issue' && !(item.kind === 'review' && item.state === 'COMMENTED')) return false
    if (item.createdAtMs === null || item.createdAtMs < Math.floor(seat.roundStartedAt / 1000) * 1000
      || (item.commitId !== null && item.commitId !== round.head)) return false
    if (snapshot.actorId !== null && item.userId !== null
      ? String(item.userId) !== String(snapshot.actorId)
      : !snapshot.actorLogin || item.user.toLowerCase() !== snapshot.actorLogin.toLowerCase()) return false
    const lines = item.body.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('>'))
    if (!lines.includes(seat.tag) || lines[0]?.startsWith(round.marker.trim()) || hasAffirmativeFindingLabel(item.body)
      || /^(?:Approved at\b|Review complete with findings\b)/i.test(lines[0] ?? '')) return false
    const commits = lines.join('\n').toLowerCase().match(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/g)
    return !!commits?.includes(round.head) && commits.includes(round.base)
  })
}

export function verifySeatOutcomeFromSnapshot(options: {
  snapshot: ForgePullEvidenceSnapshot
  tag: string
  requireExactReviewerTags: boolean
  head: string
  base: string
  baseMovedInGroup: boolean
  roundStartedAtMs: number
  marker: string
  claimedEvidenceKeys: ReadonlySet<string>
  receipt?: { kind: 'approved' | 'findings'; remoteId: number; itemType?: string } | null
}): { verdict: 'approved' | 'findings'; claimedKeys: string[] } | null {
  const {
    snapshot,
    tag,
    requireExactReviewerTags,
    head,
    base,
    baseMovedInGroup,
    roundStartedAtMs,
    marker,
    claimedEvidenceKeys,
    receipt,
  } = options

  const hasUnquotedTag = (body: string): boolean => body.split(/\r?\n/).some((line) => {
    const text = line.trim()
    return requireExactReviewerTags ? text === tag : !text.startsWith('>') && text.includes(tag)
  })
  const isExpectedAccount = (item: ForgeEvidenceItem): boolean => {
    if (item.body.startsWith(marker)) return false
    if (snapshot.actorId === null && !snapshot.actorLogin) return true
    if (snapshot.actorId !== null && item.userId !== null && String(item.userId) === String(snapshot.actorId)) return true
    if (snapshot.actorLogin && item.user.toLowerCase() === snapshot.actorLogin.toLowerCase()) return true
    return false
  }

  const matchesReceipt = (item: ForgeEvidenceItem): boolean => {
    if (!receipt) return false
    if (item.id === receipt.remoteId && (!receipt.itemType || receipt.itemType === 'any' || receipt.itemType === item.kind)) {
      return true
    }
    if (item.parentReviewId !== undefined && item.parentReviewId === receipt.remoteId && (!receipt.itemType || receipt.itemType === 'any' || receipt.itemType === 'review')) {
      return true
    }
    return false
  }

  // Inherit reviewer tag attribution from an eligible parent review (e.g. GitHub/Gitea grouped review with tagged summary and untagged inline comments).
  const taggedParentReviewIds = new Set<number>()
  for (const item of snapshot.items) {
    if (
      item.kind === 'review'
      && isExpectedAccount(item)
      && hasUnquotedTag(item.body)
      && (item.commitId === null || item.commitId === head.toLowerCase())
      && (item.createdAtMs === null || item.createdAtMs + 5_000 >= roundStartedAtMs)
    ) {
      taggedParentReviewIds.add(item.id)
    }
  }

  const hasSeatTag = (item: ForgeEvidenceItem): boolean => (
    hasUnquotedTag(item.body)
    || (item.parentReviewId !== undefined && taggedParentReviewIds.has(item.parentReviewId))
  )

  const keyOf = (item: ForgeEvidenceItem): string => `${item.kind}:${item.id}`
  const eligible = snapshot.items.filter((item) => {
    const key = keyOf(item)
    if (claimedEvidenceKeys.has(key)) return false
    if (!isExpectedAccount(item)) return false
    if (item.kind === 'review' && item.state === 'PENDING') return false
    if (item.kind === 'review' && item.state === 'COMMENTED' && item.body.trim() === '') return false
    if (item.commitId !== null && item.commitId !== head.toLowerCase()) return false
    if (item.createdAtMs !== null && item.createdAtMs + 5_000 < roundStartedAtMs) return false
    if (requireExactReviewerTags && !hasSeatTag(item)) return false
    return true
  })

  if (eligible.length === 0) return null

  const requireBoundBase = baseMovedInGroup || snapshot.base !== base
    || (snapshot.reportedBase !== undefined && snapshot.reportedBase !== base)
  const approvalItem = eligible.find((item) => {
    if (!isItemExplicitApproval(item, head, base, requireBoundBase)) return false
    if (receipt && !matchesReceipt(item)) return false
    return true
  })

  const findingItems = eligible.filter((item) => {
    if (item === approvalItem || isItemExplicitApproval(item, head, base, requireBoundBase)) return false
    if (receipt?.kind === 'findings' && matchesReceipt(item)) return true
    if (item.kind === 'review' && item.state === 'CHANGES_REQUESTED') return true
    return hasAffirmativeFindingLabel(item.body)
  })

  // Never count as approved if this seat also posted open findings in the same round!
  if (approvalItem && findingItems.length === 0 && (!receipt || receipt.kind === 'approved')) {
    return { verdict: 'approved', claimedKeys: [keyOf(approvalItem)] }
  }
  if (findingItems.length > 0 && (!receipt || (receipt.kind === 'findings' && findingItems.some(matchesReceipt)))) {
    return { verdict: 'findings', claimedKeys: findingItems.map(keyOf) }
  }
  return null
}

export function hashSeatReceiptToken(token: string): string {
  return createHash('sha256').update(`seat-receipt:${token}`, 'utf8').digest('hex')
}
