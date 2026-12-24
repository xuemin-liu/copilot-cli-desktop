export interface TerminalPullTarget {
  url: string
  owner: string
  repository: string
  number: number
}

/** Match the raw URL, before URL normalization can hide an alternate route. */
export function parseTerminalPullUrl(value: unknown): TerminalPullTarget | null {
  if (typeof value !== 'string') return null
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,9})$/.exec(value)
  if (!match || match[0] !== value || match[2] === '.' || match[2] === '..') return null
  const number = Number(match[3])
  if (number > 2147483647) return null
  return { url: value, owner: match[1]!, repository: match[2]!, number }
}

export type TerminalPullPreview = {
  kind: 'ready'
  title: string
  state: 'open' | 'closed' | 'merged' | 'draft'
  head: string
  checks: 'passed' | 'failed' | 'pending' | 'unknown'
} | { kind: 'signed-out' | 'unavailable' | 'cancelled' }
