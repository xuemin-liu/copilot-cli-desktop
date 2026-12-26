// Offline, paired scoring of human-labelled reviews. See docs/review-evaluation.md.
import { existsSync, readFileSync, realpathSync } from 'node:fs'

const variants = ['baseline', 'candidate']
const metrics = ['tokens', 'ms']
const label = value => typeof value === 'string' && value.length > 0 && value === value.trim()

function readRun(run, expected) {
  if (run == null) return 'missing'
  if (run.failed === true) return 'failed'
  if (!Array.isArray(run.findings)) throw new Error('A completed run needs a findings array')
  for (const key of metrics) {
    if (run[key] != null && (!Number.isSafeInteger(run[key]) || run[key] < 0)) throw new Error('Invalid ' + key)
  }
  const unique = new Map()
  for (const { id, verdict } of run.findings) {
    if (!label(id) || !['confirmed', 'rejected', 'pending'].includes(verdict)) throw new Error('Invalid finding')
    const contradictsCase = verdict === 'confirmed' ? !expected.includes(id) : verdict === 'rejected' && expected.includes(id)
    if (contradictsCase || (unique.has(id) && unique.get(id) !== verdict)) {
      throw new Error('Contradictory labels for ' + id)
    }
    unique.set(id, verdict)
  }
  if ([...unique.values()].includes('pending')) return 'unadjudicated'
  return {
    detected: expected.filter(id => unique.get(id) === 'confirmed').length,
    rejected: [...unique.values()].filter(verdict => verdict === 'rejected').length,
    duplicates: run.findings.length - unique.size,
  }
}

export function scoreReviews({ cases, pairs }) {
  if (!cases || typeof cases !== 'object' || Array.isArray(cases) || !Array.isArray(pairs) || !pairs.length) {
    throw new Error('Provide cases and paired runs')
  }
  for (const [name, ids] of Object.entries(cases)) {
    if (!label(name) || !Array.isArray(ids) || !ids.every(label) || new Set(ids).size !== ids.length) {
      throw new Error('Invalid expected defect IDs for ' + name)
    }
  }
  const totals = () => ({ detected: 0, falsePositives: 0, duplicates: 0, flaggedControls: 0 })
  const costs = () => ({ pairs: 0, baseline: null, candidate: null })
  const result = { scored: 0, opportunities: 0, controls: 0, excluded: [],
    baseline: totals(), candidate: totals(), tokens: costs(), ms: costs() }
  const seen = new Set()
  for (const pair of pairs) {
    const { case: name, settings, repeat } = pair
    if (!Object.hasOwn(cases, name) || !label(name) || !label(settings) || !Number.isSafeInteger(repeat) || repeat < 1) {
      throw new Error('Invalid case, settings or repeat')
    }
    const key = JSON.stringify([name, settings, repeat])
    if (seen.has(key)) throw new Error('Duplicate pair ' + key)
    seen.add(key)
    const expected = cases[name]
    const runs = variants.map(side => readRun(pair[side], expected))
    if (runs.some(run => typeof run === 'string')) {
      const [baseline, candidate] = runs.map(run => typeof run === 'string' ? run : 'complete')
      result.excluded.push({ case: name, settings, repeat, baseline, candidate })
      continue
    }
    result.scored++
    result.opportunities += expected.length
    if (!expected.length) result.controls++
    for (const [i, side] of variants.entries()) {
      const run = runs[i]
      result[side].detected += run.detected
      result[side].falsePositives += run.rejected
      result[side].duplicates += run.duplicates
      if (!expected.length && run.rejected) result[side].flaggedControls++
    }
    for (const key of metrics) {
      if (variants.some(side => pair[side][key] == null)) continue
      const cost = result[key]
      cost.pairs++
      for (const side of variants) cost[side] = (cost[side] ?? 0) + pair[side][key]
    }
  }
  for (const side of variants) {
    const counts = result[side]
    counts.recall = result.opportunities ? counts.detected / result.opportunities : null
    counts.controlFalsePositiveRate = result.controls ? counts.flaggedControls / result.controls : null
  }
  return result
}

// Node 24.0 and 24.1 lack import.meta.main. Match the release script's symlink-aware fallback.
const isMain = import.meta.main ?? (
  process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)
)
if (isMain) {
  const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  console.log(JSON.stringify(scoreReviews(input), null, 2))
}
