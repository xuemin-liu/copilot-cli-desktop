import { matchesDeliveryPull } from './deliver-pr.js'
import { hasAffirmativeFindingLabel, type ForgePullEvidenceSnapshot } from './pr-forge-evidence.js'
import { wslPull } from './wsl-pr-review.js'
import type { LinuxPull, PullCheck } from './wsl-protocol.js'
import { fullCommit } from './wsl-review-repo.js'

export function validLinuxPull(spec: LinuxPull, { pin, snapshot }: PullCheck, previous?: ForgePullEvidenceSnapshot): boolean {
  const url = wslPull(spec.url)
  const refs = snapshot?.pull
  return !!url && !!pin && /^[a-f0-9]{64}$/.test(pin.identity) && (!spec.identity || spec.identity === pin.identity)
    && pin.repository === url.repository && fullCommit(spec.head) && fullCommit(spec.base)
    && pin.head === spec.head && pin.base === spec.base && snapshot?.open === true && snapshot.merged === false
    && snapshot.sameRepo === true && snapshot.head === spec.head && snapshot.base === spec.base
    && Number.isSafeInteger(snapshot.actorId) && Number(snapshot.actorId) > 0 && Array.isArray(snapshot.items)
    && (!previous || (previous.actorId === snapshot.actorId && previous.forge === snapshot.forge
      && previous.pull?.headRef === refs?.headRef && previous.pull?.baseRef === refs?.baseRef))
    && refs?.number === url.number && !!refs.headRef && !!refs.baseRef
    && [refs.headRepo, refs.baseRepo].every(repo => repo.toLowerCase() === new URL(url.repository).pathname.slice(1).toLowerCase())
    && (!spec.target || matchesDeliveryPull(snapshot, spec.target, url.number, spec.head, spec.base))
}

export function linuxVerdict(reply: string, tag: string, head: string, base: string, marker: string, allowFollowUps: boolean,
  pendingFollowUps: readonly string[] = []) {
  const invalid = new Error('Incomplete or invalid Linux reviewer verdict. Retry this reviewer.')
  let data
  try { data = JSON.parse(reply) } catch { throw invalid }
  if (!data || Object.keys(data).sort().join() !== 'findings,followUps,summary,verdict') throw invalid
  const { verdict, summary, findings, followUps } = data
  const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
    && !/[\p{Cc}\p{Cf}]|🤖|<!--|approved at|review complete with findings|reviewed (base|head):|follow-up:|^\s*\[.*\]\s*$/iu.test(value)
  if ((verdict !== 'approved' && verdict !== 'findings') || !text(summary)
    || !Array.isArray(findings) || !Array.isArray(followUps)
    || (!allowFollowUps && followUps.some(item => !pendingFollowUps.includes(item)))
    || !findings.every(item => text(item) && /^(Blocking|Non-blocking|Nit):\s+\S/.test(item))
    || !followUps.every(item => text(item) && !hasAffirmativeFindingLabel(item))
    || (verdict === 'approved' && (findings.length || hasAffirmativeFindingLabel(summary)))) throw invalid
  const body = [
    verdict === 'approved' ? 'Approved at ' + head : 'Review complete with findings',
    tag, 'Reviewed head: ' + head, 'Reviewed base: ' + base,
    '', summary, 'Read-only Linux review. No commands or tests run by this reviewer.',
    ...findings, ...followUps.map(item => 'Follow-up: ' + item), '', '<!-- Linux review ' + marker + ' -->',
  ].join('\n')
  return { kind: verdict as 'approved' | 'findings', body, followUps: followUps as string[] }
}

export function exactLinuxPost(snapshot: ForgePullEvidenceSnapshot, id: number, body: string): boolean {
  return Number.isSafeInteger(id) && id > 0 && !!snapshot.actorId && snapshot.items.some(item => item.kind === 'issue'
    && item.id === id && String(item.userId) === String(snapshot.actorId) && item.body === body)
}
