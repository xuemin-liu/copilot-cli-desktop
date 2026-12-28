#!/usr/bin/env node
// Post an explicit, verified approval of the exact (head, base) revision assessed on GitHub, Gitee, Gitea/Forgejo, or GitLab.
//
//   node pr-approve.mjs <OWNER/REPO-or-PR-URL> <PR> <REVIEWED_HEAD> <REVIEWED_BASE> <VALIDATION_FILE> [--pr-url URL] [--origin URL] [--forge github|gitee|gitea|gitlab]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readLiveRevision } from './pr-revision.mjs'
import {
  forgeFetchJson,
  forgePaginateArray,
  hasAffirmativeFindingLabel,
  readForgeCredentials,
  resolveForgeEndpoint,
  SHA_RE,
} from './pr-forge.mjs'

async function main() {
  const argv = process.argv.slice(2)
  const VALUE_OPTS = new Set(['--origin', '--forge', '--pr-url', '--allow-http-origin'])
  const option = (name) => {
    const idx = argv.indexOf(name)
    return idx >= 0 ? argv[idx + 1] : undefined
  }
  const positional = argv.filter((val, idx) => !val.startsWith('--') && !VALUE_OPTS.has(argv[idx - 1]))
  const [target, number, rawHead, rawBase, noteFile] = positional

  if (positional.length !== 5 || !/^[1-9]\d*$/.test(number ?? '') || !SHA_RE.test(rawHead ?? '') || !SHA_RE.test(rawBase ?? '')) {
    throw new Error('Usage: pr-approve.mjs <OWNER/REPO-or-PR-URL> <PR> <REVIEWED_HEAD> <REVIEWED_BASE> <VALIDATION_FILE>')
  }
  const head = rawHead.toLowerCase()
  const base = rawBase.toLowerCase()
  const note = readFileSync(noteFile, 'utf8').replace(/^\uFEFF/, '').trim()
  if (!note || note.length > 16000) throw new Error('Supply a concise validation note and any limits')
  if (hasAffirmativeFindingLabel(note)) {
    throw new Error(
      'Validation note contains a finding severity label (e.g. "**Blocking**", "Blocking:", "Non-blocking:", or "Nit:") that causes the approval classifier to reject it as open findings. Reword the note without finding labels before approving.',
    )
  }

  const isUrlTarget = /^https?:\/\//i.test(target)
  const explicitPrUrl = option('--pr-url')
  const endpoint = resolveForgeEndpoint({
    prInput: isUrlTarget ? target : number,
    repoOption: isUrlTarget ? undefined : target,
    prUrlOption: explicitPrUrl || (isUrlTarget ? target : undefined),
    originOption: option('--origin'),
    forgeOption: option('--forge'),
    allowHttpOriginOption: option('--allow-http-origin'),
  })
  if (endpoint.prNumber !== Number(number)) {
    throw new Error(`Conflicting PR numbers: ${endpoint.prNumber} vs ${number}`)
  }

  const body = `Approved at ${head}\n\n${note}\n\nReviewed base: ${base}`
  const config = process.env.COPILOT_DESKTOP_SEAT_RECEIPT
    ? JSON.parse(readFileSync(process.env.COPILOT_DESKTOP_SEAT_RECEIPT, 'utf8')) : null
  if (config && (config.head !== head || config.base !== base)) throw new Error('Reviewer revision changed. Reassess before approving.')
  const verify = async (pull, get) => {
    const live = await readLiveRevision(endpoint, pull, get)
    if (live.head !== head || live.base !== base || (config?.refs &&
      (config.refs.headRef !== live.headRef || config.refs.baseRef !== live.baseRef))) {
      throw new Error('PR closed or changed. Reassess before approving.')
    }
  }

  if (endpoint.forge === 'github') {
    const gh = process.env.PR_POLL_GH || 'gh'
    const hostArgs = endpoint.hostname && endpoint.hostname !== 'github.com' && !process.env.PR_POLL_GH
      ? ['--hostname', endpoint.hostname]
      : []
    const api = (args, input) =>
      execFileSync(gh, ['api', ...hostArgs, ...args], { encoding: 'utf8', input, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
    const root = `repos/${endpoint.repoPath}/pulls/${endpoint.prNumber}`
    const actor = Number(api(['user', '--jq', '.id']))
    // The same note can be submitted again on a Retry. Only deduplicate within this seat attempt.
    let summary = body
    if (config) {
      if (typeof config.attempt === 'string' && /^[a-f0-9]{16}$/.test(config.attempt)) {
        const marker = createHash('sha256').update(`desktop-approval:${config.attempt}`).digest('hex').slice(0, 32)
        summary += `\n\n<!-- desktop-approval ${marker} -->`
      }
    }
    const matches = review => review.user?.id === actor && review.state === 'COMMENTED' && review.submitted_at &&
      String(review.commit_id).toLowerCase() === head && review.body === summary
    const existing = api([`${root}/reviews`, '--paginate', '--jq', '.[] | {id, body, commit_id, state, submitted_at, user: {id: .user.id}}'])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .find(matches)
    await verify(JSON.parse(api([root])), path => JSON.parse(api([path])))
    const posted = existing ?? JSON.parse(
      api([`${root}/reviews`, '--method', 'POST', '--input', '-'], JSON.stringify({ body: summary, commit_id: head, event: 'COMMENT' })),
    )
    if (!Number.isSafeInteger(posted.id) || posted.id <= 0) throw new Error('Missing review ID. Reconcile on GitHub before retrying.')
    const confirmed = JSON.parse(api([`${root}/reviews/${posted.id}`]))
    if (confirmed.id !== posted.id || !matches(confirmed)) {
      throw new Error('Approval review could not be verified. Reconcile on GitHub before retrying.')
    }
    console.log(JSON.stringify({ id: confirmed.id, kind: 'review', url: confirmed.html_url, head, base }))
    return
  }

  const cred = readForgeCredentials(endpoint)
  if (!cred) {
    throw new Error(
      `No credentials available for ${endpoint.httpOrigin} (configure host-scoped Git credentials or an origin-bound forge token).`,
    )
  }
  const get = async path => (await forgeFetchJson(endpoint, path, { cred })).data

  if (endpoint.forge === 'gitee') {
    const repoApi = `/api/v5/repos/${endpoint.repoPath}`
    const pullApi = `${repoApi}/pulls/${endpoint.prNumber}`
    const [{ data: actor }, comments] = await Promise.all([
      forgeFetchJson(endpoint, '/api/v5/user', { cred }),
      forgePaginateArray(endpoint, `${pullApi}/comments`, cred),
    ])
    if (!Number.isSafeInteger(actor?.id) || actor.id < 1) throw new Error('Could not verify the Gitee account.')
    const existing = comments.find((comment) => comment.user?.id === actor.id && comment.body === body && !comment.path && comment.diff_position_id == null)
    const { data: pull } = await forgeFetchJson(endpoint, pullApi, { cred })
    await verify(pull, get)
    const posted = existing ?? (await forgeFetchJson(endpoint, `${pullApi}/comments`, {
      method: 'POST',
      cred,
      body: new URLSearchParams({ body }),
    })).data
    if (!Number.isSafeInteger(posted?.id) || posted.id < 1) throw new Error('Gitee returned no comment ID. Reconcile on the host before retrying.')
    const { data: confirmed } = await forgeFetchJson(endpoint, `${repoApi}/pulls/comments/${posted.id}`, { cred })
    if (confirmed?.id !== posted.id || confirmed.user?.id !== actor.id || confirmed.body !== body || confirmed.path || confirmed.diff_position_id != null) {
      throw new Error('Gitee PR approval could not be verified. Reconcile on the host before retrying.')
    }
    console.log(JSON.stringify({ id: confirmed.id, kind: 'issue', url: confirmed.html_url ?? pull.html_url, head, base }))
    return
  }

  if (endpoint.forge === 'gitea') {
    const repoApi = `/api/v1/repos/${endpoint.repoPath}`
    const [{ data: actor }, { data: pull }] = await Promise.all([
      forgeFetchJson(endpoint, '/api/v1/user', { cred }),
      forgeFetchJson(endpoint, `${repoApi}/pulls/${endpoint.prNumber}`, { cred }),
    ])
    const reviews = await forgePaginateArray(endpoint, `${repoApi}/pulls/${endpoint.prNumber}/reviews`, cred)
    const existing = Array.isArray(reviews)
      // A dismissed review no longer approves, so it is never the approval to reuse.
      ? reviews.find((r) => r.user?.id === actor.id && String(r.commit_id ?? '').toLowerCase() === head && r.body === body && r.dismissed !== true)
      : null
    await verify(pull, get)
    const created = existing ?? (await forgeFetchJson(endpoint, `${repoApi}/pulls/${endpoint.prNumber}/reviews`, {
      method: 'POST',
      cred,
      body: { commit_id: head, event: 'COMMENT', body },
    })).data
    const { data: confirmed } = await forgeFetchJson(endpoint, `${repoApi}/pulls/${endpoint.prNumber}/reviews/${created.id}`, { cred })
    if (String(confirmed.commit_id ?? '').toLowerCase() !== head || confirmed.body !== body || confirmed.user?.id !== actor.id || confirmed.dismissed === true) {
      throw new Error('Gitea review approval could not be verified after posting.')
    }
    console.log(
      JSON.stringify({
        id: confirmed.id,
        kind: 'review',
        url: confirmed.html_url ?? `${endpoint.httpOrigin}/${endpoint.repoPath}/pulls/${endpoint.prNumber}`,
        head,
        base,
      }),
    )
    return
  }

  // GitLab REST v4
  const encodedProject = encodeURIComponent(endpoint.repoPath)
  const mrApi = `/api/v4/projects/${encodedProject}/merge_requests/${endpoint.prNumber}`
  const [{ data: actor }, { data: mr }] = await Promise.all([
    forgeFetchJson(endpoint, '/api/v4/user', { cred }),
    forgeFetchJson(endpoint, mrApi, { cred }),
  ])
  const notes = await forgePaginateArray(endpoint, `${mrApi}/notes`, cred)
  const existing = Array.isArray(notes) ? notes.find((n) => n.author?.id === actor.id && n.body === body) : null
  await verify(mr, get)
  const created = existing ?? (await forgeFetchJson(endpoint, `${mrApi}/notes`, {
    method: 'POST',
    cred,
    body: { body },
  })).data
  const { data: confirmed } = await forgeFetchJson(endpoint, `${mrApi}/notes/${created.id}`, { cred })
  if (confirmed.body !== body || confirmed.author?.id !== actor.id) {
    throw new Error('GitLab approval note could not be verified after posting.')
  }
  console.log(
    JSON.stringify({
      id: confirmed.id,
      kind: 'issue',
      url: `${mr.web_url ?? `${endpoint.httpOrigin}/${endpoint.repoPath}/-/merge_requests/${endpoint.prNumber}`}#note_${confirmed.id}`,
      head,
      base,
    }),
  )
}

main().catch((error) => {
  console.error(error?.message || String(error))
  process.exitCode = 1
})
