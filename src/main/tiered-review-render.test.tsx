import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReviewPrForm } from '../renderer/components/WorkflowFollowups.js'
import { TieredReviewResults } from '../renderer/components/TieredReviewResults.js'
import { normalizeDesktopConfig } from './desktop-config.js'
import { DEFAULT_TIERED_REVIEW } from './tiered-review-settings.js'

test('the PR form shows the selected workspace tier and its specific consent', () => {
  const lean = { ...DEFAULT_TIERED_REVIEW, tier: 'lite' as const }
  const profiles = normalizeDesktopConfig({ profiles: [{ id: 'profile', path: process.cwd(), name: 'Example', tieredReview: lean }] }).profiles
  assert.ok(profiles[0])
  const tiered = renderToStaticMarkup(<ReviewPrForm profiles={profiles} activeProfileId={profiles[0].id} />)
  assert.match(tiered, /Start Lite review/)
  assert.match(tiered, /Allow the assigned providers/)
  assert.doesNotMatch(tiered, /Start the review loop/)
  const existing = renderToStaticMarkup(<ReviewPrForm />)
  assert.match(existing, /Start the review loop/)
  assert.match(existing, /sandbox with network access/)
})

test('Tasks shows degraded results, the pinned revision and explicit unavailable seats', () => {
  const markup = renderToStaticMarkup(<TieredReviewResults runs={[{
    id: 'run', url: 'https://github.com/owner/project/pull/12', profileId: 'profile', startedAt: 100, endedAt: 2100,
    tier: 'lite', phase: 'complete', degraded: true, quorum: 2, freshness: 'stale',
    revision: { repository: 'owner/project', number: 12, head: 'abcdef01', base: '00000000', headRef: 'feature', baseRef: 'main' },
    reviewers: [{ id: '1', cli: 'codex', model: 'model', state: 'unavailable', detail: 'Model unavailable' }],
    findings: [],
  }]} />)
  for (const label of ['degraded', 'stale', 'Model unavailable', 'No usable review results', 'quorum 2']) {
    assert.ok(markup.includes(label), `Missing ${label}`)
  }
})
