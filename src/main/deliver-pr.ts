import type { MeetingDelivery } from './meeting.js'
import { resolveTrustedForgeEndpoint, type ForgePullEvidenceSnapshot } from './pr-forge-evidence.js'

export interface DeliveryTarget {
  repository: string
  base: string
  head: string
}

export interface DeliveryGrant {
  meetingId: string
  sessionId: string
  profileId: string
  checkout: string
  origin: string
  target: DeliveryTarget
  expiresAt: number
  agreedPost?: string
}

export function isDeliverPrRequest(prompt: string | null): boolean {
  const firstLine = prompt?.trimStart().split(/\r?\n/, 1)[0] ?? ''
  return /^(?:\/|\$)?deliver-pr(?=\s|$)/i.test(firstLine)
}

function isBranch(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(value)
    && !value.includes('..') && value !== 'HEAD'
    && value.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

export function readDeliveryTarget(post: string): DeliveryTarget | null {
  const [firstLine = ''] = post.split(/\r?\n/, 1)
  const json = /^<!-- deliver-pr (\{.{1,512}\}) -->$/.exec(firstLine)?.[1]
  if (!json || post.slice(firstLine.length).trim().length === 0) return null
  try {
    const { repository, base, head } = JSON.parse(json) as Partial<DeliveryTarget>
    if (typeof repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repository)
      || repository.split('/').some(part => part === '.' || part === '..')
      || !isBranch(base) || !isBranch(head) || base === head) return null
    return { repository: repository.toLowerCase(), base, head }
  } catch {
    return null
  }
}

export function deliveryGrantMatches(options: {
  grant: DeliveryGrant
  sessionId: string | undefined
  profileId: string
  checkout: string
  wake: MeetingDelivery | null
  agreedPost: string | null
  now: number
}): boolean {
  const { grant, sessionId, profileId, checkout, wake, agreedPost, now } = options
  const agreed = agreedPost === null ? null : readDeliveryTarget(agreedPost)
  return grant.expiresAt > now && grant.sessionId === sessionId && grant.profileId === profileId && grant.checkout === checkout
    && wake?.meetingId === grant.meetingId && wake.kind === 'agreed'
    && agreed?.repository === grant.target.repository && agreed.base === grant.target.base && agreed.head === grant.target.head
}

export function matchesDeliveryPull(
  snapshot: ForgePullEvidenceSnapshot,
  target: DeliveryTarget,
  number: number,
  head: string,
  base: string,
): boolean {
  const pull = snapshot.pull
  return snapshot.forge !== 'gitlab' && snapshot.open && !snapshot.merged && snapshot.sameRepo
    && pull?.number === number && Number.isSafeInteger(snapshot.actorId) && Number(snapshot.actorId) > 0 && pull.authorId === snapshot.actorId
    && pull.headRepo.toLowerCase() === target.repository && pull.baseRepo.toLowerCase() === target.repository
    && pull.headRef === target.head && pull.baseRef === target.base
    && snapshot.head === head && snapshot.base === base
}

export function deliveryPullUrlMatches(origin: string, prUrl: string, prNumber: number, target: DeliveryTarget): boolean {
  const expected = resolveTrustedForgeEndpoint({ origin, prNumber, prUrl: null })
  const supplied = resolveTrustedForgeEndpoint({
    origin: '', prNumber, prUrl, ...(expected?.protocol === 'http' ? { allowHttpOrigin: expected.httpOrigin } : {}),
  })
  return expected !== null && supplied?.httpOrigin === expected.httpOrigin
    && expected.repoPath.toLowerCase() === target.repository && supplied.repoPath.toLowerCase() === target.repository
}
