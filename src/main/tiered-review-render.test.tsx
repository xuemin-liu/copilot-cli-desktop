import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReviewPrForm } from '../renderer/components/WorkflowFollowups.js'
import { ManualReviewProvider, PreviewReview } from '../renderer/components/ManualReview.js'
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

test('preview offers review only for a matching session project and never defaults to another profile', () => {
  const { profiles } = normalizeDesktopConfig({ profiles: [{ id: 'project', path: process.cwd(), name: 'Project' }] })
  const project = profiles[0]!
  const preview = (workspaceId: string | undefined, wslDistro?: string) =>
    <PreviewReview url="https://github.com/owner/project/pull/12" workspaceId={workspaceId} wslDistro={wslDistro} />
  const render = (id: string | undefined, distro?: string) => renderToStaticMarkup(
    <ManualReviewProvider desktop={{ profiles }} onError={assert.fail}>{preview(id, distro)}</ManualReviewProvider>)
  assert.equal(renderToStaticMarkup(preview(project.id)), '')
  assert.doesNotMatch(render(undefined), /Start AI Review/)
  assert.doesNotMatch(render('removed'), /Start AI Review/)
  assert.doesNotMatch(render(project.id, 'Ubuntu'), /Start AI Review/)
  assert.match(render(project.id), /Start AI Review/)
  assert.doesNotMatch(render(project.id), /checkbox|submit/)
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
