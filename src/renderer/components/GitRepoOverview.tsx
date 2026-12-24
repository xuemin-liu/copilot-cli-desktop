import type { JSX } from 'react'
import type { GitRepoSummary } from '../../main/git-types.js'

export type OverviewStatusKind = 'unavailable' | 'needs-review' | 'loading' | 'stale' | 'refreshing' | 'conflicts' | 'changes' | 'clean'

export interface OverviewStatusInfo {
  kind: OverviewStatusKind
  label: string
  detail: string | null
}

export interface OverviewRepoGroup {
  /** Stable key for rendering. */
  key: string
  /** Primary repository checkout when listed in the workspace, or null for a synthetic unlisted-repo group. */
  primary: GitRepoSummary | null
  /** Main repository name when multiple linked worktrees share an unlisted main repository. */
  unlistedName: string | null
  /** Linked worktrees belonging to this group, ordered by relative path. */
  worktrees: GitRepoSummary[]
}

const isLinkedWorktree = (repo: GitRepoSummary): boolean => repo.linkedWorktree === true || repo.kind === 'worktree'

function breakdownParts(repo: GitRepoSummary, includeConflicts: boolean): string | null {
  const parts: string[] = []
  const conflicts = repo.conflictCount ?? 0
  if (includeConflicts && conflicts > 0) parts.push(`${conflicts} conflict${conflicts === 1 ? '' : 's'}`)
  if (repo.merging) parts.push('merge in progress')
  const staged = repo.stagedCount ?? 0
  const unstaged = repo.unstagedCount ?? 0
  const untracked = repo.untrackedCount ?? 0
  if (staged > 0) parts.push(`${staged} staged`)
  if (unstaged > 0) parts.push(`${unstaged} changed`)
  if (untracked > 0) parts.push(`${untracked} untracked`)
  if (repo.statusTruncated) parts.push('list truncated')
  return parts.length > 0 ? parts.join(' · ') : null
}

function lastKnownDetail(repo: GitRepoSummary): string | null {
  const conflicts = repo.conflictCount ?? 0
  if (conflicts > 0) {
    const rest = breakdownParts(repo, true)
    return rest ? `Last known: ${rest}` : `Last known: ${conflicts} conflict${conflicts === 1 ? '' : 's'}`
  }
  if (repo.changeCount > 0) {
    const breakdown = breakdownParts(repo, false)
    const count = `${repo.changeCount.toLocaleString()} change${repo.changeCount === 1 ? '' : 's'}`
    return breakdown ? `Last known: ${count} (${breakdown})` : `Last known: ${count}`
  }
  return repo.merging ? 'Last known: merge in progress' : 'Last known status may be out of date.'
}

/**
 * Status summary for one checkout in the Repositories overview.
 * Precedence keeps unavailable, needs-review, loading, stale, and refreshing states strictly distinct from "Clean".
 */
export function overviewStatus(
  repo: GitRepoSummary,
  options: { stale?: boolean; refreshing?: boolean } = {},
): OverviewStatusInfo {
  if (repo.state === 'error') {
    return { kind: 'unavailable', label: 'Unavailable', detail: repo.error ?? 'This repository could not be read.' }
  }
  if (repo.state === 'needs-review') {
    return { kind: 'needs-review', label: 'Needs review', detail: 'Review repository settings before reading status.' }
  }
  if (repo.statusLoaded === false) {
    return { kind: 'loading', label: 'Loading…', detail: null }
  }
  if (options.stale) {
    return { kind: 'stale', label: 'Stale', detail: lastKnownDetail(repo) }
  }
  if (options.refreshing) {
    return { kind: 'refreshing', label: 'Refreshing…', detail: lastKnownDetail(repo) }
  }
  const conflicts = repo.conflictCount ?? 0
  if (conflicts > 0) {
    return {
      kind: 'conflicts',
      label: `${conflicts} conflict${conflicts === 1 ? '' : 's'}`,
      detail: breakdownParts(repo, false),
    }
  }
  if (repo.changeCount > 0) {
    return {
      kind: 'changes',
      label: `${repo.changeCount.toLocaleString()} change${repo.changeCount === 1 ? '' : 's'}`,
      detail: breakdownParts(repo, false),
    }
  }
  if (repo.merging) return { kind: 'changes', label: 'Merge in progress', detail: null }
  return {
    kind: 'clean',
    label: repo.kind === 'parent' ? 'Clean (tracked)' : 'Clean',
    detail: repo.kind === 'parent' ? 'Untracked files are not scanned for parent repositories.' : null,
  }
}

/** Branch label for a checkout whose status has been read, or null when unread/unavailable. */
export function overviewBranchLabel(repo: GitRepoSummary): string | null {
  if (repo.state !== 'ready' || repo.statusLoaded === false) return null
  if (repo.detached) return 'Detached HEAD'
  if (repo.headOid === null) return repo.branch ? `${repo.branch} (no commits yet)` : 'No commits yet'
  return repo.branch ?? 'No commits yet'
}

/**
 * Group discovered checkouts by repository where identity is known:
 * - Linked worktrees whose main repository is listed (`worktreeOf`) nest under that main checkout.
 * - Multiple linked worktrees sharing an unlisted main repository (`worktreeGroup`) share a synthetic group header.
 * - Independent repositories and lone linked worktrees remain standalone groups.
 * Every input checkout is emitted exactly once in deterministic order.
 */
export function groupOverviewRepos(repos: readonly GitRepoSummary[]): OverviewRepoGroup[] {
  const byId = new Map(repos.map(repo => [repo.id, repo]))
  const childrenByMain = new Map<string, GitRepoSummary[]>()
  const attached = new Set<string>()

  // Only attach a checkout as a child when its listed parent is not itself a linked worktree of another listed repo.
  const listedParentOf = (repo: GitRepoSummary): GitRepoSummary | null => {
    if (!repo.worktreeOf || repo.worktreeOf === repo.id) return null
    const parent = byId.get(repo.worktreeOf)
    if (!parent) return null
    if (parent.worktreeOf && parent.worktreeOf !== parent.id && byId.has(parent.worktreeOf)) return null
    return parent
  }

  for (const repo of repos) {
    const parent = listedParentOf(repo)
    if (!parent) continue
    attached.add(repo.id)
    const list = childrenByMain.get(parent.id) ?? []
    list.push(repo)
    childrenByMain.set(parent.id, list)
  }

  // Count standalone linked worktrees sharing an unlisted main repository identity.
  const unlistedByGroup = new Map<string, { name: string; items: GitRepoSummary[] }>()
  for (const repo of repos) {
    if (attached.has(repo.id) || !repo.worktreeGroup) continue
    const existing = unlistedByGroup.get(repo.worktreeGroup.id)
    if (existing) existing.items.push(repo)
    else unlistedByGroup.set(repo.worktreeGroup.id, { name: repo.worktreeGroup.name, items: [repo] })
  }

  const groups: OverviewRepoGroup[] = []
  const emittedUnlisted = new Set<string>()
  const sortWorktrees = (items: readonly GitRepoSummary[]): GitRepoSummary[] =>
    [...items].sort((a, b) => a.relativePath.localeCompare(b.relativePath))

  for (const repo of repos) {
    if (attached.has(repo.id)) continue
    const groupId = repo.worktreeGroup?.id
    const unlisted = groupId ? unlistedByGroup.get(groupId) : undefined
    if (groupId && unlisted && unlisted.items.length >= 2) {
      if (emittedUnlisted.has(groupId)) continue
      emittedUnlisted.add(groupId)
      groups.push({
        key: `group:${groupId}`,
        primary: null,
        unlistedName: unlisted.name,
        worktrees: sortWorktrees(unlisted.items),
      })
      continue
    }
    groups.push({
      key: repo.id,
      primary: repo,
      unlistedName: null,
      worktrees: sortWorktrees(childrenByMain.get(repo.id) ?? []),
    })
  }
  return groups
}

function OverviewCheckoutRow({
  repo,
  selected,
  nested,
  stale,
  refreshing,
  onSelect,
}: {
  repo: GitRepoSummary
  selected: boolean
  nested: boolean
  stale: boolean
  refreshing: boolean
  onSelect(repo: GitRepoSummary): void
}): JSX.Element {
  const status = overviewStatus(repo, { stale, refreshing })
  const branch = overviewBranchLabel(repo)
  const linked = isLinkedWorktree(repo)
  const ahead = repo.state === 'ready' && repo.statusLoaded !== false ? repo.ahead ?? 0 : 0
  const behind = repo.state === 'ready' && repo.statusLoaded !== false ? repo.behind ?? 0 : 0
  const pathText = repo.relativePath
  return (
    <button
      type="button"
      className={`git-overview-row git-overview-tone-${status.kind}${nested ? ' git-overview-row-worktree' : ''}${selected ? ' git-overview-row-selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      title={`Open ${repo.name} (${pathText})`}
      onClick={() => onSelect(repo)}
    >
      <span className="git-overview-dot" aria-hidden="true" />
      <span className="git-overview-main">
        <span className="git-overview-top">
          <span className="git-overview-name">
            {repo.name}
            {repo.kind === 'parent' && <em> (parent)</em>}
            {linked && <em> (worktree)</em>}
          </span>
          <span className={`git-overview-badge git-overview-badge-${status.kind}`}>{status.label}</span>
        </span>
        <span className="git-overview-path">{pathText}</span>
        {branch !== null && (
          <span className="git-overview-branch">
            <span>{branch}</span>
            {ahead > 0 && <span className="git-ahead">↑{ahead}</span>}
            {behind > 0 && <span className="git-behind">↓{behind}</span>}
          </span>
        )}
        {status.detail && <span className="git-overview-detail">{status.detail}</span>}
      </span>
    </button>
  )
}

export interface GitRepoOverviewProps {
  repos: readonly GitRepoSummary[]
  selectedRepoId: string | null
  stale?: boolean
  refreshing?: boolean
  onSelect(repo: GitRepoSummary): void
}

/**
 * Read-only multi-repository overview for the Git panel.
 * Lists discovered repositories and grouped linked worktrees with status/change/conflict indicators and opens the
 * existing detailed view when a checkout row is selected. Contains no Git write controls.
 */
export function GitRepoOverview({
  repos,
  selectedRepoId,
  stale = false,
  refreshing = false,
  onSelect,
}: GitRepoOverviewProps): JSX.Element {
  const groups = groupOverviewRepos(repos)
  const statuses = repos.map(repo => overviewStatus(repo, { stale, refreshing }))
  const conflicts = statuses.filter(item => item.kind === 'conflicts').length
  const changed = statuses.filter(item => item.kind === 'changes').length
  const attention = statuses.filter(item => item.kind === 'unavailable' || item.kind === 'needs-review').length
  const summaryParts = [
    `${repos.length} checkouts`,
    conflicts > 0 ? `${conflicts} with conflicts` : '',
    changed > 0 ? `${changed} with changes` : '',
    attention > 0 ? `${attention} needing attention` : '',
  ].filter(Boolean)

  return (
    <section className="git-overview" aria-label="Repositories overview">
      <div className="git-overview-header">
        <h3>Repositories</h3>
        <span className="git-overview-summary">{summaryParts.join(' · ')}</span>
      </div>
      {stale && (
        <p className="git-message git-message-warning" role="status">
          Showing the last known status. Use Rescan repositories to refresh.
        </p>
      )}
      {!stale && refreshing && (
        <p className="git-message git-message-info" role="status">
          Refreshing repository status…
        </p>
      )}
      <div className="git-overview-groups">
        {groups.map(group => (
          <div key={group.key} className="git-overview-group">
            {group.primary && (
              <OverviewCheckoutRow
                repo={group.primary}
                selected={group.primary.id === selectedRepoId}
                nested={false}
                stale={stale}
                refreshing={refreshing}
                onSelect={onSelect}
              />
            )}
            {group.unlistedName && (
              <div className="git-overview-group-head">
                {group.unlistedName} <em>(linked worktrees)</em>
              </div>
            )}
            {group.worktrees.length > 0 && (
              <div
                className="git-overview-worktrees"
                role="group"
                aria-label={`Linked worktrees of ${group.primary?.name ?? group.unlistedName ?? 'repository'}`}
              >
                {group.worktrees.map(worktree => (
                  <OverviewCheckoutRow
                    key={worktree.id}
                    repo={worktree}
                    selected={worktree.id === selectedRepoId}
                    nested
                    stale={stale}
                    refreshing={refreshing}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}
