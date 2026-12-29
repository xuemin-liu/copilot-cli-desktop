import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTO_READING_MS, autoChoiceText, autoReason, autoRefusals, type AutoCandidate, limitLeft, rankAutoClis, readingIsFresh, worthAsking } from './auto-cli.js'
import { emptyCliQuotaSnapshot, type CliQuotaSnapshot, type CliQuotaWindow } from './cli-quota-types.js'
import type { SessionCli } from './session-cli.js'
import { autoCliText, followAutoCli } from '../renderer/auto-cli-choice.js'

const NOW = Date.parse('2026-12-29T12:00:00Z')
const window = (id: string, remainingPercent: number | null, more: Partial<CliQuotaWindow> = {}): CliQuotaWindow =>
  ({ id, label: id, usedPercent: remainingPercent === null ? null : 100 - remainingPercent, remainingPercent, windowMinutes: 300, resetsAt: null, ...more })
const reading = (cli: SessionCli, windows: CliQuotaWindow[], more: Partial<CliQuotaSnapshot> = {}): AutoCandidate =>
  ({ cli, snapshot: { ...emptyCliQuotaSnapshot(cli, true), source: 'check', staleReason: null, updatedAt: new Date(NOW).toISOString(), windows, ...more } })
const none = (cli: SessionCli): AutoCandidate => ({ cli, snapshot: null })
const order = (candidates: AutoCandidate[], preferred: SessionCli | null = null) => rankAutoClis(candidates, preferred, NOW).map(({ cli, standing }) => cli + ':' + standing)

test('Auto orders CLIs by the tightest limit left, then unknown, exhausted and signed out', () => {
  const candidates = [
    reading('copilot', [], { staleReason: 'signed-out' }),
    reading('claude', [window('five_hour', 0), window('seven_day', 90)]),
    none('codex'),
    reading('antigravity', [window('gemini-5h', 1)]),
  ]
  assert.deepEqual(order(candidates), ['antigravity:left', 'codex:unknown', 'claude:exhausted', 'copilot:signed-out'])
  assert.deepEqual(order([reading('claude', [window('five_hour', 95), window('seven_day', 20)]), reading('codex', [window('codex:primary', 40)])]),
    ['codex:left', 'claude:left'])
})

test('Auto takes the last used CLI only between equals', () => {
  assert.deepEqual(order([none('copilot'), none('claude'), none('codex')], 'codex')[0], 'codex:unknown')
  assert.deepEqual(order([reading('claude', [window('five_hour', 50)]), reading('codex', [window('codex:primary', 51)])], 'claude')[0], 'codex:left')
})

test('a limit of one model counts only for a project that uses this model', () => {
  const claude = reading('claude', [window('five_hour', 80), window('seven_day_opus', 5)])
  assert.equal(limitLeft(claude, NOW), 80)
  assert.equal(limitLeft({ ...claude, model: 'claude-opus-5-6' }, NOW), 5)
  assert.equal(limitLeft({ ...claude, model: 'sonnet' }, NOW), 80)
  const version = reading('claude', [window('five_hour', 80), window('seven_day_opus_5_6', 5)])
  assert.equal(limitLeft({ ...version, model: 'claude-opus-5-6' }, NOW), 5)
  assert.equal(limitLeft({ ...version, model: 'claude-opus-4-6' }, NOW), 80)
  const codex = reading('codex', [window('codex:primary', 90, { label: '5h' }), window('codex_x:primary', 0, { label: 'GPT-5.3-Codex-Spark 5h' })])
  assert.equal(limitLeft(codex, NOW), 90)
  assert.equal(limitLeft({ ...codex, model: 'gpt-5.3-codex' }, NOW), 90)
  assert.equal(limitLeft({ ...codex, model: 'gpt-5.3-codex-spark' }, NOW), 0)
  const agy = reading('antigravity', [window('gemini-5h', 90), window('3p-5h', 10)])
  assert.equal(limitLeft(agy, NOW), 10)
  assert.equal(limitLeft({ ...agy, model: 'Gemini 3.1 Pro' }, NOW), 90)
  assert.equal(limitLeft({ ...agy, model: 'Claude Sonnet' }, NOW), 10)
  assert.equal(limitLeft(reading('copilot', [window('completions', 3), window('premium_interactions', 60)]), NOW), 60)
  assert.equal(limitLeft(reading('copilot', [window('chat', null, { unlimited: true })]), NOW), 100)
  assert.equal(limitLeft(reading('antigravity', [window('gemini-5h', 0, { disabled: true })]), NOW), null)
})

test('a limit that was reset since the reading no longer counts, and the CLI is asked again', () => {
  const candidate = reading('codex', [window('codex:primary', 0, { resetsAt: new Date(NOW - 1).toISOString() }), window('codex:secondary', 70)])
  assert.equal(limitLeft(candidate, NOW), 70)
  assert.equal(readingIsFresh(candidate, NOW), false)
  assert.equal(limitLeft(reading('codex', [window('codex:primary', 0, { resetsAt: new Date(NOW - 1).toISOString() })]), NOW), null)
})

test('old, provisional and missing readings are asked again, but not over and over', () => {
  const old = { updatedAt: new Date(NOW - AUTO_READING_MS - 1).toISOString() }
  const windows = [window('codex:primary', 50)]
  assert.equal(worthAsking(reading('codex', windows), undefined, NOW), false)
  for (const candidate of [none('codex'), reading('codex', windows, old), reading('codex', windows, { provisional: true })])
    assert.equal(worthAsking(candidate, undefined, NOW), true)
  assert.equal(worthAsking(reading('codex', windows, old), { at: NOW - 10_000, answered: false }, NOW), false)
  assert.equal(worthAsking(reading('codex', windows, old), { at: NOW - 60_000, answered: false }, NOW), true)
  // It answered that it has no limits: with an API key it would only say so again.
  assert.equal(worthAsking(none('claude'), { at: NOW - 60_000, answered: true }, NOW), false)
  assert.equal(worthAsking(none('claude'), { at: NOW - AUTO_READING_MS, answered: true }, NOW), true)
})

test('the reason says what decided, how old it is, and when limits could not be compared', () => {
  const reason = (candidates: AutoCandidate[], shown = true) => { const ranks = rankAutoClis(candidates, null, NOW); return autoReason(ranks[0]!, ranks, shown) }
  assert.equal(reason([reading('codex', [window('codex:primary', 84.6)])]), '85% left')
  assert.equal(reason([reading('codex', [window('codex:primary', 0.2)])]), '<1% left')
  assert.match(reason([reading('codex', [window('codex:primary', 40)], { updatedAt: new Date(NOW - 20 * 60_000).toISOString() })]), /^40% left as of 20/)
  assert.equal(reason([none('codex')]), 'no CLI reported a limit')
  assert.match(reason([none('codex')], false), /turn on CLI usage/)
  assert.match(reason([none('codex'), reading('claude', [window('five_hour', 0)])]), /others have none left/)
  assert.equal(reason([reading('claude', [window('five_hour', 0)])]), 'no CLI has limit left')
  // Taken after a better one could not start.
  const second = (candidates: AutoCandidate[]) => { const ranks = rankAutoClis(candidates, null, NOW); return autoReason(ranks[1]!, ranks, true) }
  assert.match(second([reading('claude', [window('five_hour', 90)]), reading('codex', [window('codex:primary', 0)])]), /used up, but the CLIs before it/)
  assert.match(second([reading('claude', [window('five_hour', 90)]), none('codex')]), /unknown, and no CLI with limit left/)
  assert.equal(autoRefusals([{ cli: 'copilot', why: 'Busy' }, { cli: 'claude', why: 'Trust it' }, { cli: 'codex', why: 'Busy' }]),
    'Copilot CLI, Codex CLI: Busy. Claude Code: Trust it')
  const [rank] = rankAutoClis([reading('codex', [window('codex:primary', 85)])], null, NOW)
  assert.equal(autoChoiceText(rank!, '85% left'), 'Auto chose Codex CLI (85% left)')
})

test('the dialog shows what is known first, waits only for missing limits, and ignores a late answer', async () => {
  const asked: boolean[] = [], shown: (SessionCli | null)[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const ask = async (_id: string, wait: boolean) => {
    asked.push(wait)
    if (wait) await held
    return { cli: wait ? 'codex' as const : 'copilot' as const, reason: '85% left', settled: wait }
  }
  const turn = () => new Promise(resolve => setImmediate(resolve))
  const leave = followAutoCli('one', ask, answer => shown.push(answer.cli))
  followAutoCli('two', ask, answer => shown.push(answer.cli))
  await turn()
  assert.deepEqual(shown, ['copilot', 'copilot'])
  leave()
  release()
  await turn()
  assert.deepEqual(shown, ['copilot', 'copilot', 'codex'])
  asked.length = 0
  followAutoCli('known', async (_id, wait) => { asked.push(wait); return { cli: 'claude', reason: '', settled: true } }, () => {})
  await turn()
  assert.deepEqual(asked, [false], 'fresh limits are not read again')
  let failure
  followAutoCli('broken', async () => { throw new Error('WSL did not answer') }, answer => { failure = answer })
  await turn()
  assert.deepEqual(failure, { cli: null, reason: 'WSL did not answer', settled: true })
  assert.match(autoCliText(null), /Checking/)
  assert.equal(autoCliText({ cli: 'codex', reason: '85% left', settled: true }), 'Auto → Codex CLI, 85% left')
  assert.match(autoCliText({ cli: 'codex', reason: '85% left', settled: false }), /So far Codex CLI.*Checking/)
})
