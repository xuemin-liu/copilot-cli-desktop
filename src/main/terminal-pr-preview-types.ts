export interface TerminalPullTarget {
  url: string
  owner: string
  repository: string
  number: number
}

export function isTerminalPullRepository(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(value)
    && !value.endsWith('/.') && !value.endsWith('/..')
}

/** Match the raw URL, before URL normalization can hide an alternate route. */
export function parseTerminalPullUrl(value: unknown): TerminalPullTarget | null {
  if (typeof value !== 'string') return null
  const match = /^https:\/\/github\.com\/(.{3,140})\/pull\/([1-9][0-9]{0,9})$/.exec(value)
  if (!match || !isTerminalPullRepository(match[1])) return null
  const [owner, repository] = match[1].split('/')
  const number = Number(match[2])
  if (number > 2147483647) return null
  return { url: value, owner: owner!, repository: repository!, number }
}

export type TerminalPullPreview = {
  kind: 'ready'
  title: string
  state: 'open' | 'closed' | 'merged' | 'draft'
  head: string
  checks: 'passed' | 'failed' | 'pending' | 'unknown'
  /** Display hint only. The manual review workflow checks the live PR again. */
  review: 'own' | 'other-author' | 'fork' | 'unknown' | 'outside-workspace'
} | { kind: 'signed-out' | 'unavailable' | 'cancelled' }

/** Numbers always refer to the repository displayed when the person selected the PR. */
export function terminalPullInput(input: string, repository: string | null): TerminalPullTarget | null {
  const value = input.trim()
  if (repository && /^#?[1-9][0-9]{0,9}$/.test(value)) {
    return parseTerminalPullUrl(`https://github.com/${repository}/pull/${value.replace(/^#/, '')}`)
  }
  return parseTerminalPullUrl(value)
}

export interface TerminalPullWorkspace {
  repository: string
  branch: string | null
}

export interface TerminalPullSummary {
  number: number
  title: string
  base: string
  matchesBranch: boolean
}

/** Each connection is independently exhausted. Never infer a unique match from an incomplete branch page. */
export interface TerminalPullPage extends TerminalPullWorkspace {
  openAfter: string | null
  branchAfter: string | null
}

export type TerminalPullDiscovery = {
  kind: 'ready'
  workspace: TerminalPullWorkspace
  pulls: TerminalPullSummary[]
  next: TerminalPullPage | null
} | {
  kind: 'unknown' | 'signed-out' | 'unavailable' | 'cancelled'
  workspace: TerminalPullWorkspace | null
}
