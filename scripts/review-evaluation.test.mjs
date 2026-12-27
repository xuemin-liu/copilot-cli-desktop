import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scoreReviews } from './review-evaluation.mjs'

const hit = { id: 'wrap', verdict: 'confirmed' }
const noise = { id: 'style', verdict: 'rejected' }
const clean = { findings: [] }
const pair = { case: 'bug', settings: 'quick', repeat: 1, baseline: clean, candidate: clean }
const score = (...pairs) => scoreReviews({ cases: { bug: ['wrap'], control: [] }, pairs })

test('the CLI prints JSON with four missing pairs for the documented template', t => {
  const guide = readFileSync(new URL('../docs/review-evaluation.md', import.meta.url), 'utf8')
  const directory = mkdtempSync(join(tmpdir(), 'review-evaluation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const sample = join(directory, 'sample.json')
  writeFileSync(sample, guide.split('```json')[1].split('```')[0])
  const report = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'review-evaluation.mjs'), sample], { encoding: 'utf8' }))
  assert.equal(report.scored, 0)
  assert.deepEqual(report.excluded.map(pair => pair.case), ['title', 'title-fixed', 'wrap', 'wrap-fixed'])
})

test('count each defect once per review and compare costs only across matched measurements', () => {
  const report = score(
    { ...pair, baseline: { findings: [noise, noise], tokens: 0 }, candidate: { findings: [hit, hit], tokens: 35, ms: 10 } },
    { ...pair, repeat: 2, baseline: { findings: [hit], ms: 7, tokens: 3 }, candidate: { findings: [hit], ms: 5 } },
    { ...pair, case: 'control', baseline: { findings: [noise] } },
    { ...pair, case: 'control', settings: 'deep' },
  )
  assert.equal(report.scored, 4)
  assert.equal(report.opportunities, 2)
  assert.equal(report.controls, 2)
  assert.deepEqual(report.baseline, { detected: 1, falsePositives: 2, duplicates: 1, flaggedControls: 1,
    recall: 0.5, controlFalsePositiveRate: 0.5 })
  assert.deepEqual(report.candidate, { detected: 2, falsePositives: 0, duplicates: 1, flaggedControls: 0,
    recall: 1, controlFalsePositiveRate: 0 })
  assert.deepEqual(report.tokens, { pairs: 1, baseline: 0, candidate: 35 })
  assert.deepEqual(report.ms, { pairs: 1, baseline: 7, candidate: 5 })
})

test('exclude incomplete pairs symmetrically and distinguish unavailable metrics from zero', () => {
  const report = score({ ...pair, baseline: { failed: true }, candidate: { findings: [hit] } },
    { ...pair, repeat: 2, baseline: { findings: [{ ...hit, verdict: 'pending' }] }, candidate: null })
  assert.equal(report.scored, 0)
  assert.deepEqual(report.excluded.map(row => [row.baseline, row.candidate]), [['failed', 'complete'], ['unadjudicated', 'missing']])
  assert.equal(report.candidate.detected, 0)
  assert.equal(report.candidate.recall, null)
  assert.equal(score(pair).baseline.controlFalsePositiveRate, null)
  assert.equal(score({ ...pair, case: 'control' }).candidate.recall, null)
  assert.deepEqual(score(pair).tokens, { pairs: 0, baseline: null, candidate: null })
})

test('reject ambiguous pairs, invalid measurements and contradictory judgments', () => {
  assert.throws(() => score(pair, pair), /Duplicate pair/)
  assert.throws(() => score({ ...pair, case: 'unknown' }), /Invalid case/)
  assert.throws(() => score({ ...pair, baseline: {} }), /findings array/)
  assert.throws(() => score({ ...pair, baseline: { ...clean, ms: -1 } }), /Invalid ms/)
  assert.throws(() => score({ ...pair, baseline: { findings: [noise, { ...noise, verdict: 'confirmed' }] } }), /Contradictory/)
  assert.throws(() => score({ ...pair, candidate: { findings: [{ ...hit, verdict: 'rejected' }] } }), /Contradictory/)
  assert.throws(() => score({ ...pair, case: 'control', candidate: { findings: [hit] } }), /Contradictory/)
})
