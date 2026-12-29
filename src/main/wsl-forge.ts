// Trusted Linux workspace operations. None of these are available on the guest or reviewer connection.
import { execFile } from 'node:child_process'
import { matchesDeliveryPull, readDeliveryTarget } from './deliver-pr.js'
import { fetchForgePullEvidence, ghEnterpriseChildEnv, isVerifiedGitea, linuxDeliveryActor, readCredentialsViaGit,
  resolveTrustedForgeEndpoint, resolveVerifiedForgeKind, reviewOriginMatchesPull, setLinuxForgeTools } from './pr-forge-evidence.js'
import { inspectReviewCommitAgentConfigs } from './pr-review-launch.js'
import { inspectTargetAdvance } from './pr-review-retention.js'
import { originReviewTips, revisionChange, type ReviewRefs } from './pr-review-revision.js'
import type { FolderChangesDeps } from './meeting-folder-changes.js'
import type { CodePin, PullCheck, WslRequest } from './wsl-protocol.js'
import { codePin, repositoryIdentity } from './wsl-linux-review.js'
import { nativeProgram } from './wsl-linux-session.js'
import { fullCommit, readReviewRepo, reviewRepository } from './wsl-review-repo.js'
import { wslPull } from './wsl-pr-review.js'

type Request = Extract<WslRequest, { op: 'pull-check' | 'pull-publish' | 'code-pin' }>
type Endpoint = NonNullable<Awaited<ReturnType<typeof resolveVerifiedForgeKind>>>
class ReviewError extends Error {}

export async function linuxForge(root: string, deps: FolderChangesDeps, request: Request, authorize: () => Promise<boolean>, githubMeter?: import('./pr-forge-evidence.js').GithubReadMeter) {
  try {
    if (request.op === 'code-pin' && !request.target) return await codePin(root, deps)
    const git = await nativeProgram('git', process.env)
    if (!git) throw new ReviewError('Install Git in this WSL distribution.')
    const gh = await nativeProgram('gh', process.env)
    setLinuxForgeTools({ git, gh })
    const { runner } = deps
    const identity = await repositoryIdentity(root)
    const { revision, origin } = await readReviewRepo(root, runner, deps.trust)
    const run = async (...args: string[]) => {
      const result = await runner.run({ cwd: root, args, kind: args[0] === 'ls-remote' ? 'network' : 'read',
        disableHooks: true, timeoutMs: 30_000, maxStdoutBytes: 64_000, environment: { extra: { GIT_NO_REPLACE_OBJECTS: '1' } } })
      if (result.exitCode !== 0 || result.stdoutTruncated) throw new ReviewError('Check Linux Git, origin authentication and branch ancestry.')
      return result.stdout.toString().replace(/\r?\n$/, '')
    }
    const pull = request.op === 'code-pin' ? undefined : request.pull
    const url = pull && wslPull(pull.url)
    if (pull && (!url || url.repository !== revision.repository || !reviewOriginMatchesPull(origin, url.url, url.number)
      || !fullCommit(pull.head) || !fullCommit(pull.base) || (pull.identity && identity !== pull.identity))) {
      throw new ReviewError('The Linux origin, worktree or PR URL changed.')
    }
    const target = request.op === 'code-pin' ? request.target : request.pull.target
    const parsed = resolveTrustedForgeEndpoint({ origin, prNumber: url?.number ?? 1, prUrl: url?.url ?? null })
    const endpoint = parsed && await resolveVerifiedForgeKind({ endpoint: parsed, projectCwd: '/', runner })
    if (!endpoint || endpoint.httpOrigin + '/' + endpoint.repoPath.toLowerCase() !== revision.repository.toLowerCase()) {
      throw new ReviewError('Use a verified GitHub, Gitee, Gitea or GitLab origin in Linux.')
    }
    if (endpoint.forge === 'github' && (!gh || endpoint.protocol !== 'https')) {
      throw new ReviewError('Install Linux gh and sign in to the HTTPS GitHub host.')
    }
    if (target) {
      const valid = readDeliveryTarget('<!-- deliver-pr ' + JSON.stringify(target) + ' -->\nPlan')
      if (!valid || valid.repository !== endpoint.repoPath.toLowerCase() || endpoint.forge === 'gitlab'
        || (endpoint.forge === 'gitea' && !await isVerifiedGitea(endpoint, '/', runner))
        || reviewRepository(await run('remote', 'get-url', '--push', '--all', 'origin')) !== revision.repository) {
        throw new ReviewError('Check the delivery provider, agreed repository and Linux push destination.')
      }
    }
    if (request.op === 'code-pin') {
      if (!target) throw new ReviewError('Missing delivery target.')
      const planned = request.beforePush
      const actorId = await linuxDeliveryActor(endpoint, runner).catch(() => null)
      if (!actorId || (planned && planned.actorId !== actorId)) throw new ReviewError('Sign in to the same Linux forge account used for the plan.')
      const base = 'refs/heads/' + target.base
      const branch = 'refs/heads/' + target.head
      const refs = await run('ls-remote', '--heads', 'origin', base, branch)
      if (refs !== (planned?.head ?? revision.head) + '\t' + base || identity !== await repositoryIdentity(root)) {
        throw new ReviewError('Start from the exact remote base and choose a new task branch. Check Linux origin and restart delivery.')
      }
      if (planned) {
        if (identity !== planned.identity || planned.repository !== revision.repository || !fullCommit(planned.head)
          || await run('symbolic-ref', 'HEAD') !== branch) throw new ReviewError('The delivery checkout, origin or task branch changed.')
        await run('merge-base', '--is-ancestor', planned.head, revision.head)
      } else if (await run('for-each-ref', '--format=%(refname)', branch)) throw new ReviewError('Choose an unused local task branch.')
      return { identity, actorId, ...revision } satisfies CodePin
    }
    const { head, base } = request.pull
    const inspect = request.op === 'pull-check' && request.inspect
    const handoff = request.op === 'pull-check' && request.handoff && !inspect
    // Never fetch in a background read. Both tips must already be on Linux origin branches.
    const inspection = inspect ? await inspectReviewCommitAgentConfigs(runner, root, '', head, base) : undefined
    if (inspection && (!inspection.complete || inspection.modifiedAgentConfigs.length)) {
      throw new ReviewError('Fetch both origin branches and check for changed CLI/MCP configuration or missing merge history.')
    }
    const read = async (metadataOnly = false, retry?: ReviewRefs): Promise<Awaited<ReturnType<typeof fetchForgePullEvidence>>> => {
      const snap = await fetchForgePullEvidence({ endpoint, projectCwd: '/', userDataDir: '/', runner, liveBranchTips: true, metadataOnly, githubMeter })
      if (!snap.actorId) throw new ReviewError('Sign in to the forge in this Linux distribution. For GitHub run gh auth login.')
      const refs = snap.pull
      if (!snap.open || snap.merged || !snap.sameRepo || !fullCommit(snap.head) || !fullCommit(snap.base)
        || refs?.number !== endpoint.prNumber || !refs.headRef || !refs.baseRef
        || [refs.headRepo, refs.baseRepo].some(repo => repo.toLowerCase() !== endpoint.repoPath.toLowerCase())
        || (request.pull.refs && (request.pull.refs.head !== refs.headRef || request.pull.refs.base !== refs.baseRef))
        || (retry && (retry.headRef !== refs.headRef || retry.baseRef !== refs.baseRef))
        || (target && !matchesDeliveryPull(snap, target, endpoint.prNumber, snap.head, snap.base))
        || identity !== await repositoryIdentity(root)
        || (await readReviewRepo(root, runner, deps.trust)).revision.repository !== revision.repository) {
        throw new ReviewError('PR identity or revisions changed. Verify the open same-repository PR and both exact tips in Linux.')
      }
      const disagreement = revisionChange(snap, await originReviewTips(runner, root, origin, refs))
      const moved = !handoff && revisionChange({ head, base }, snap)
      if (disagreement || moved) {
        if (!retry) return read(metadataOnly, refs)
        throw new ReviewError((disagreement ? 'The Linux origin and forge disagree. ' + disagreement : moved) +
          ' Refresh the branches and retry.')
      }
      return snap
    }
    if (request.op === 'pull-check') {
      const from = handoff ? request.advancedFrom : undefined
      if (from !== undefined && !fullCommit(from)) throw new ReviewError('Invalid target branch commit.')
      const snapshot = await read(request.metadata === true)
      const result: PullCheck = { pin: { identity, head: snapshot.head, base: snapshot.base, repository: revision.repository },
        snapshot, ...(inspection ? { inspection } : {}),
        ...(from && (request.checkMerge || from !== base || snapshot.base !== base) ? { advance: await inspectTargetAdvance(runner, root, from, snapshot) } : {}) }
      if (result.advance && snapshot.pull && revisionChange(snapshot, await originReviewTips(runner, root, origin, snapshot.pull))) {
        throw new ReviewError('The Linux PR branches moved during the merge check. Verify both tips and try again.')
      }
      if (Buffer.byteLength(JSON.stringify(result)) > 10 * 1024 * 1024) throw new ReviewError('PR evidence exceeds the Linux review limit.')
      return result
    }

    const { actor, body } = request
    const write = await publisher(endpoint, deps, gh, body)
    const snapshot = await read(true)
    if (String(snapshot.actorId) !== actor || !await authorize()) throw new ReviewError('Review cancelled or Linux account changed.')
    // Never repeat an uncertain POST. Reconcile a lost response using the unique body on the same PR.
    const id = await write().catch(() => null)
    const live = await read()
    const matches = live.items.filter(item => item.kind === 'issue' && item.body === body && String(item.userId) === actor)
    if (String(live.actorId) !== actor || matches.length !== 1 || (id !== null && matches[0]!.id !== id)) {
      throw new ReviewError('Could not confirm the Linux reviewer post. Inspect the PR before Retry.')
    }
    return matches[0]!.id
  } catch (error) {
    if (error instanceof ReviewError) throw error
    throw new Error(request.op === 'code-pin' && !request.target
      ? 'Open a trusted Linux repository root or linked worktree with a readable HEAD. Check the Linux Git panel.'
      : 'Check Linux Git trust, origin branches and forge sign-in (gh auth status for GitHub).')
  }
}

async function publisher(endpoint: Endpoint, { runner }: FolderChangesDeps, gh: string | null, body: string) {
  const { forge, repoPath, prNumber, hostname, httpOrigin } = endpoint
  if (forge === 'github' && gh) {
    return () => new Promise<number>((resolve, reject) => {
      const child = execFile(gh, ['api', '--hostname', hostname, '-X', 'POST',
        'repos/' + repoPath + '/issues/' + prNumber + '/comments', '--input', '-'],
      { cwd: '/', env: ghEnterpriseChildEnv(hostname), timeout: 30_000 }, (error, output) => {
        if (error) return reject(error)
        try { resolve(Number(JSON.parse(output).id)) } catch (e) { reject(e) }
      })
      child.stdin?.on('error', reject).end(JSON.stringify({ body }))
    })
  }
  const route = forge === 'gitea' ? '/api/v1/repos/' + repoPath + '/issues/' + prNumber + '/comments'
    : forge === 'gitee' ? '/api/v5/repos/' + repoPath + '/pulls/' + prNumber + '/comments'
    : '/api/v4/projects/' + encodeURIComponent(repoPath) + '/merge_requests/' + prNumber + '/notes'
  const headers = await readCredentialsViaGit(runner, '/', endpoint)
  if (!Object.keys(headers).length) throw new ReviewError('Configure Linux forge credentials for this host.')
  return async () => {
    const response = await fetch(httpOrigin + route, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ body }), redirect: 'error', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error('Unconfirmed comment.')
    return Number((await response.json() as { id: number }).id)
  }
}
