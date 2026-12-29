// Shared by Desktop, the WSL worker and the standalone author/reviewer tools.
// A PR can report an old base SHA indefinitely. Read the branches in the repository
// selected by the caller, then check that the PR still names those branches.
const commit = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : ''

function branchName(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 1024 || ref.includes('..') || ref.includes('@{')
    || /[\x00-\x20\x7f~^:?*\[\\]/.test(ref) || ref.endsWith('.')
    || ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new Error('Missing or invalid PR branch name.')
  }
  return ref
}

// Whether the forge says the PR merges cleanly: true, false, or null while it is unknown. Its answer can still describe
// a merge it tested against an older base, so callers that need the live pair must check that pair themselves.
export function forgeMergeable(forge, pull) {
  if (forge === 'gitlab') {
    const { merge_status: status, detailed_merge_status: detail, has_conflicts: conflicts } = pull
    if (conflicts === true || status === 'cannot_be_merged' || detail === 'conflict') return false
    return status === 'can_be_merged' && !['need_rebase', 'checking', 'unchecked', 'preparing'].includes(detail) ? true : null
  }
  if (pull.mergeable === true) return true
  // Gitea also answers false while it is still checking, after an error and for a draft. Gitee does not say what it means.
  return forge === 'github' && pull.mergeable === false ? false : null
}

export async function readLiveRevision({ forge, repoPath, prNumber }, pull, get) {
  const gitlab = forge === 'gitlab'
  const project = encodeURIComponent(repoPath)
  const prefix = forge === 'github' ? '' : forge === 'gitee' ? '/api/v5/' : '/api/v1/'
  const repo = prefix + 'repos/' + repoPath
  const path = gitlab ? '/api/v4/projects/' + project + '/merge_requests/' + prNumber : repo + '/pulls/' + prNumber
  const identity = pr => gitlab ? [
    pr.iid, pr.state, pr.source_project_id, pr.target_project_id, pr.source_branch, pr.target_branch, pr.author?.id,
  ] : [
    pr.number, pr.state, Boolean(pr.merged || pr.merged_at), pr.head?.repo?.id, pr.base?.repo?.id,
    pr.head?.repo?.full_name, pr.base?.repo?.full_name, pr.head?.ref, pr.base?.ref, pr.head?.sha, pr.user?.id,
  ]
  if ((gitlab ? pull.iid : pull.number) !== prNumber
    || (gitlab ? pull.state !== 'opened' : pull.state !== 'open' || pull.merged || pull.merged_at)) {
    throw new Error('PR closed or changed. Verify the repository and pull request.')
  }
  const source = gitlab ? pull.source_project_id : pull.head?.repo?.id
  const target = gitlab ? pull.target_project_id : pull.base?.repo?.id
  if (!Number.isSafeInteger(source) || source < 1) {
    throw new Error('Cannot verify the PR source repository. Check that it still exists and you have access.')
  }
  if (!Number.isSafeInteger(target) || target < 1) {
    throw new Error('Cannot verify the PR target repository. Check the PR URL and your access.')
  }
  if (!gitlab && (typeof pull.base.repo.full_name !== 'string' || pull.base.repo.full_name.toLowerCase() !== repoPath.toLowerCase())) {
    throw new Error('The PR target repository does not match the requested repository. Check the current PR URL and origin after a rename or transfer.')
  }
  const headRef = branchName(gitlab ? pull.source_branch : pull.head?.ref)
  const baseRef = branchName(gitlab ? pull.target_branch : pull.base?.ref)
  const branch = async (ref, projectId) => {
    const root = gitlab ? '/api/v4/projects/' + projectId + '/repository' : repo
    const result = await get(root + '/branches/' + encodeURIComponent(ref))
    if (result?.name !== ref) throw new Error('The forge returned a different branch. Check the PR and retry.')
    return commit(result.commit?.sha ?? result.commit?.id)
  }
  // Standalone tools can read forks. Never construct a second repository URL
  // from a PR-supplied repository name. Desktop separately refuses fork PRs.
  const [head, base] = await Promise.all([
    gitlab || source === target ? branch(headRef, source) : commit(pull.head.sha),
    branch(baseRef, gitlab && source !== target ? target : project),
  ])
  if (!head || !base) throw new Error('The forge did not return both live branch tips. Check the PR and retry.')
  const current = await get(path)
  if (!current || JSON.stringify(identity(current)) !== JSON.stringify(identity(pull))) {
    throw new Error('The pull or merge request state or branches changed while checking the branch tips. Check the PR and retry.')
  }
  // GitLab stores a separate, potentially older diff version. Its source branch wins too.
  if (!gitlab && head !== commit(pull.head.sha)) throw new Error('PR closed or changed. The PR head and source branch disagree. Refresh and retry.')
  // GitLab's diff_refs.base_sha is the merge base, not a target-tip observation.
  const reportedBase = gitlab ? '' : commit(current.base?.sha)
  return { head, base, headRef, baseRef, reportedBase, mergeable: forgeMergeable(forge, current) }
}
