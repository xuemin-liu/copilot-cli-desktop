import type { TempReviewerGroup } from './pr-temp-reviewers.js'
import { githubRemoteRepository, type GithubApi } from './workflow-github.js'

type Group = Pick<TempReviewerGroup, 'id' | 'origin' | 'prUrl' | 'prNumber' | 'head' | 'consentGranted'>
type Target = { repository: string; number: number; head: string; groupId: string }
type Report = { name: string; url: string; associated: boolean }
type Check = { name: string; state: string; url: string | null; run: string | null; attempt: string | null }
type Page<T> = { items: T[]; limited: boolean } | null
export interface TestEvidence {
  groupId: string
  head: string
  reports: Page<Report>
  checks: Page<Check>
}

// The generic review flow permits a mismatched PR URL after a warning. Never use it for authenticated reads.
export function evidenceTarget(group: Group): Target | null {
  const { origin, prUrl, prNumber, head, id } = group
  if (!group.consentGranted || !prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1 || !/^[a-f0-9]{40}$/i.test(head)) return null
  const repository = githubRemoteRepository(origin)
  if (!repository || !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/(?:git@)?github\.com\/)/i.test(origin)) return null
  const canonical = `https://github.com/${repository}/pull/${prNumber}`
  if (prUrl !== null && prUrl.toLowerCase().replace(/\/$/, '') !== canonical) return null
  return { repository, number: prNumber, head, groupId: id }
}

function label(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 120) : ''
}

function checkLink(value: unknown, root: string) {
  if (typeof value !== 'string' || value.length > 2048 || !value.toLowerCase().startsWith(root + '/')) return null
  const path = value.slice(root.length)
  const job = /^\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(?:\/job\/\d+)?$/.exec(path)
  if (!job && !/^\/(?:runs|checks\/runs)\/\d+(?:\?check_suite_focus=true)?$/.test(path)) return null
  return { url: value, run: job?.[1] ?? null, attempt: job?.[2] ?? null }
}

// Only project display fields. The preview returns Markdown or HTML bodies inline.
function page<T>(values: unknown, project: (row: Record<string, unknown>) => T | null): Page<T> {
  if (!Array.isArray(values)) return null
  const items: T[] = []
  for (const row of values.slice(0, 100)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const item = project(row)
    if (item) items.push(item)
  }
  return { items, limited: values.length >= 100 }
}

export async function readTestEvidence(api: GithubApi, target: Target): Promise<TestEvidence> {
  const { repository, number, head, groupId } = target
  const root = `https://github.com/${repository}`
  const matches = (oid: unknown) => typeof oid === 'string' && oid.toLowerCase() === head.toLowerCase()
  const [reports, checks] = await Promise.allSettled([
    api(`repos/${repository}/pulls/${number}/artifacts?per_page=100&commit_oid=${head}`).then(data =>
      page(data, row => {
        if (row.commit_oid !== null && !matches(row.commit_oid)) return null
        if (typeof row.number !== 'number' || !Number.isSafeInteger(row.number) || row.number < 1) return null
        return {
          name: label(row.name) || `Artifact #${row.number}`, associated: row.commit_oid !== null,
          url: `${root}/pull/${number}/artifacts/${row.number}`,
        }
      })),
    api(`repos/${repository}/commits/${head}/check-runs?filter=latest&per_page=100`).then(data =>
      page((data as { check_runs?: unknown } | null)?.check_runs, row => {
        if (!matches(row.head_sha)) return null
        const link = checkLink(row.html_url, root) ?? checkLink(row.details_url, root)
        return {
          name: label(row.name) || 'Check', state: label(row.conclusion) || label(row.status) || 'unknown',
          ...(link ?? { url: null, run: null, attempt: null }),
        }
      })),
  ])
  return { groupId, head, reports: reports.status === 'fulfilled' ? reports.value : null, checks: checks.status === 'fulfilled' ? checks.value : null }
}

export function evidenceReader(groupFor: (id: string) => Group | undefined | null, api: () => Promise<GithubApi>) {
  const pending = new Map<string, Promise<TestEvidence | null>>()
  return async (id: string, head: string): Promise<TestEvidence | null> => {
    const group = groupFor(id)
    const target = group && evidenceTarget(group)
    if (!target || target.head !== head) return null
    const key = id + ':' + head
    const existing = pending.get(key)
    if (existing) return existing
    const request = api().then(client => readTestEvidence(client, target)).then(result => {
      const current = groupFor(id)
      return current === group && current?.head === head && current.consentGranted ? result : null
    }).catch(() => null).finally(() => pending.delete(key))
    pending.set(key, request)
    return request
  }
}
