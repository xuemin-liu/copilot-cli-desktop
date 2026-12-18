import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { EvidenceResults } from '../renderer/components/PrTestEvidence.js'
import { evidenceReader, evidenceTarget, readTestEvidence, type TestEvidence } from './pr-test-evidence.js'

const head = 'a'.repeat(40)
const root = 'https://github.com/o/r'
const group = { id: 'run', origin: 'git@github.com:O/R.git', prUrl: root + '/pull/7', prNumber: 7, head, consentGranted: true }
const target = evidenceTarget(group)!
const job = { name: 'CI', head_sha: head, conclusion: 'failure', html_url: root + '/actions/runs/123/attempts/2/job/45' }
const render = (evidence: TestEvidence) => renderToStaticMarkup(<EvidenceResults evidence={evidence} openUrl={() => {}} />)

test('only consented GitHub runs with matching origin and PR can request evidence', () => {
  assert.deepEqual(target, { groupId: 'run', repository: 'o/r', number: 7, head })
  assert.deepEqual(evidenceTarget({ ...group, prUrl: null, origin: root + '.git' }), target)
  for (const change of [{ consentGranted: false }, { head: 'abc' }, { prNumber: 8 }, { prUrl: root + '/pull/7/files' },
    { origin: 'https://github.com.evil/o/r' }, { prUrl: 'https://github.com/x/r/pull/7' }, { origin: root + '2' }]) {
    assert.equal(evidenceTarget({ ...group, ...change }), null)
  }
})

test('uses the pinned head and drops stale, malformed and executable content', async () => {
  const paths: string[] = []
  const evidence = await readTestEvidence(async path => {
    paths.push(path)
    return path.includes('/artifacts') ? [
      { number: 3, id: 100, name: 'Re\u202eport', body: '<script>pass</script>', commit_oid: head.toUpperCase() },
      { number: 4, name: 'Unlinked', commit_oid: null },
      { number: 5, commit_oid: 'b'.repeat(40) }, { number: 6 }, { number: 7, commit_oid: '' },
    ] : { check_runs: [job, { ...job, head_sha: 'b'.repeat(40) }] }
  }, target)
  assert.deepEqual(paths, [`repos/o/r/pulls/7/artifacts?per_page=100&commit_oid=${head}`, `repos/o/r/commits/${head}/check-runs?filter=latest&per_page=100`])
  assert.deepEqual(evidence.reports?.items, [
    { name: 'Re port', associated: true, url: root + '/pull/7/artifacts/3' },
    { name: 'Unlinked', associated: false, url: root + '/pull/7/artifacts/4' },
  ])
  assert.equal(evidence.checks?.items.length, 1)
  const html = render(evidence)
  assert.match(html, /reported for.*aaaaaaa.*Re port.*Without a commit association.*Unlinked/)
  assert.match(html, /failure · Run 123 · Attempt 2/)
  assert.doesNotMatch(html, /passed|tested/i)
})

test('empty, forbidden and unsupported artifact reads retain the failing job link', async () => {
  for (const status of [200, 403, 404]) {
    const evidence = await readTestEvidence(async path => {
      if (path.includes('/check-runs')) return { check_runs: [job] }
      if (status !== 200) throw new Error('HTTP ' + status)
      return []
    }, target)
    assert.equal(evidence.checks?.items[0]?.url, job.html_url)
    assert.match(render(evidence), status === 200 ? /No matching PR artifacts/ : /PR artifacts unavailable/)
  }
})

test('check links stay on GitHub in the same repository and on check or job pages', async () => {
  const unsafe = ['javascript:alert(1)', 'http://github.com/o/r/runs/2', 'https://github.com.evil/o/r/runs/2',
    'https://github.com/x/r/runs/2', root + '/runs/2?redirect=bad', root + '/runs/' + '3'.repeat(2048), root + '/releases/download/x']
  const evidence = await readTestEvidence(async () => ({ check_runs: [
    ...unsafe.map(html_url => ({ ...job, html_url })), { ...job, html_url: '', details_url: root + '/runs/2' },
  ] }), target)
  assert.deepEqual(evidence.checks?.items.map(item => item.url), [...unsafe.map(() => null), root + '/runs/2'])
})

test('coalesces repeated reads and rejects results after a round advances', async () => {
  const current = { ...group }
  let calls = 0
  const read = evidenceReader(() => current, async () => {
    calls++
    return async () => []
  })
  assert.equal(await read(group.id, 'other'), null)
  const first = read(group.id, head)
  const second = read(group.id, head)
  current.head = 'b'.repeat(40)
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.equal(calls, 1)
  assert.equal((await read(group.id, current.head))?.head, current.head)
})
