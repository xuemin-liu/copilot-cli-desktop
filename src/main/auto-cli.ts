// No Node imports: the renderer bundles this file for its types and texts.

import { formatQuotaAge, isQuotaWindowExpired, type CliQuotaSnapshot, type CliQuotaWindow } from './cli-quota-types.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

/** A reading this old still decides for Auto. An older one is read again first. */
export const AUTO_READING_MS = 5 * 60_000
/** How long a start waits for limits. A CLI that answers later still counts for the next one. */
export const AUTO_WAIT_MS = 30_000
/** How long a CLI may take to report its limits. Longer than a start waits, for that next one. */
export const LIMIT_CHECK_MS = 45_000

/** The last time a CLI was asked for its limits, whatever came of it. */
export interface Asked { at: number; answered: boolean }

export interface AutoCandidate {
  cli: SessionCli
  snapshot: CliQuotaSnapshot | null
  /** The model the project selects for this CLI, if any. */
  model?: string | undefined
}

/**
 * `left`: it reported a limit and has some left. `unknown`: it can start, but no limit is known, as with an API key.
 * `exhausted`: nothing is left. `signed-out`: it said so itself.
 */
export type AutoStanding = 'left' | 'unknown' | 'exhausted' | 'signed-out'

export interface AutoRank {
  cli: SessionCli
  standing: AutoStanding
  left: number | null
  /** Set when the limit had to be judged by an old reading. */
  age: string | null
}

/** What the new-session dialog shows. `cli` is null while nothing is known about the CLIs of a workspace yet. */
export interface AutoCliAnswer {
  cli: SessionCli | null
  reason: string
  /** False while limits are still being read, so a better answer can follow. */
  settled: boolean
}

export function profileCliModel(profile: Pick<WorkspaceProfile, 'launch' | 'otherCli'>, cli: SessionCli): string | undefined {
  return (cli === 'copilot' ? profile.launch?.model : profile.otherCli?.[cli]?.model) || undefined
}

const words = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean)

/** Whether a limit restricts the sessions this project would start. */
function applies(cli: SessionCli, window: CliQuotaWindow, model: string | undefined, all: readonly CliQuotaWindow[]): boolean {
  if (window.disabled || (!window.unlimited && window.remainingPercent === null)) return false
  const { id } = window
  // Code completions belong to editors.
  if (cli === 'copilot') return id !== 'completions'
  if (cli === 'codex') {
    // Codex names the limits of single models apart from the plan's own.
    if (id.startsWith('codex:') || !all.some((other) => other.id.startsWith('codex:'))) return true
    // The label is the limit's name and then its duration. A limit of `gpt-5.3-codex-spark` is none of `gpt-5.3-codex`.
    return model !== undefined && words(window.label).slice(0, -1).join(' ') === words(model).join(' ')
  }
  if (cli === 'claude') {
    if (!id.startsWith('seven_day_')) return true
    const named = model === undefined ? [] : words(model)
    return id.slice('seven_day_'.length).split('_').every((word) => named.includes(word))
  }
  const group = model === undefined ? null : /gemini/i.test(model) ? 'gemini-' : /claude|gpt/i.test(model) ? '3p-' : null
  return group === null || !/^(?:gemini|3p)-/.test(id) || id.startsWith(group)
}

function applicable({ cli, snapshot, model }: AutoCandidate): CliQuotaWindow[] {
  return snapshot ? snapshot.windows.filter((window) => applies(cli, window, model, snapshot.windows)) : []
}

/** Whether this reading can decide as it is, without asking the CLI again. */
export function readingIsFresh(candidate: AutoCandidate, nowMs: number): boolean {
  const { snapshot } = candidate
  if (!snapshot?.updatedAt || snapshot.provisional) return false
  const age = nowMs - Date.parse(snapshot.updatedAt)
  if (!(age >= -60_000 && age <= AUTO_READING_MS)) return false
  if (snapshot.staleReason === 'signed-out') return true
  const windows = applicable(candidate)
  return windows.length > 0 && windows.every((window) => !isQuotaWindowExpired(window, nowMs))
}

/** Whether asking the CLI now can tell more. One without limits, such as with an API key, would only answer the same again. */
export function worthAsking(candidate: AutoCandidate, asked: Asked | undefined, nowMs: number): boolean {
  if (readingIsFresh(candidate, nowMs)) return false
  return !asked || nowMs - asked.at >= (asked.answered && !candidate.snapshot?.windows.length ? AUTO_READING_MS : 60_000)
}

/** The part of its tightest limit a CLI has left, in percent. Null when no limit is known. */
export function limitLeft(candidate: AutoCandidate, nowMs: number): number | null {
  // Nothing is known about a window since it was reset. The others still hold.
  const windows = applicable(candidate).filter((window) => !isQuotaWindowExpired(window, nowMs))
  return windows.length ? Math.min(...windows.map((window) => window.unlimited ? 100 : window.remainingPercent!)) : null
}

const ORDER: readonly AutoStanding[] = ['left', 'unknown', 'exhausted', 'signed-out']

/** The CLIs in the order Auto tries them. `preferred` wins between equals. */
export function rankAutoClis(candidates: readonly AutoCandidate[], preferred: SessionCli | null, nowMs: number): AutoRank[] {
  const ranks = candidates.map((candidate): AutoRank => {
    const left = limitLeft(candidate, nowMs)
    const standing: AutoStanding = candidate.snapshot?.staleReason === 'signed-out' ? 'signed-out'
      : left === null ? 'unknown' : left > 0 ? 'left' : 'exhausted'
    return { cli: candidate.cli, standing, left, age: left === null || readingIsFresh(candidate, nowMs) ? null
      : formatQuotaAge(candidate.snapshot!.updatedAt, nowMs) }
  })
  const place = (cli: SessionCli): number => cli === preferred ? -1 : SESSION_CLIS.indexOf(cli)
  return ranks.sort((a, b) => ORDER.indexOf(a.standing) - ORDER.indexOf(b.standing)
    || (b.left ?? 0) - (a.left ?? 0) || place(a.cli) - place(b.cli))
}

/** Why Auto took this CLI, for example "85% left". Those that rank before it could not start. */
export function autoReason(rank: AutoRank, ranks: readonly AutoRank[], usageShown: boolean): string {
  const some = (standing: AutoStanding): boolean => ranks.some((other) => other.standing === standing)
  switch (rank.standing) {
    case 'left': return `${Math.round(rank.left!) || '<1'}% left${rank.age && rank.age !== 'just now' ? ` as of ${rank.age}` : ''}`
    case 'exhausted': return some('left') || some('unknown') ? 'its limit is used up, but the CLIs before it could not start' : 'no CLI has limit left'
    case 'signed-out': return 'sign in to it first'
    case 'unknown':
      if (!usageShown) return 'turn on CLI usage in Settings to compare limits'
      return some('left') ? 'its limit is unknown, and no CLI with limit left could start'
        : some('exhausted') ? 'its limit is unknown and the others have none left' : 'no CLI reported a limit'
  }
}

export interface AutoRefusal { cli: SessionCli; why: string }

/** Equal reasons are told once: what a rule keeps of this text is short. */
export function autoRefusals(refused: readonly AutoRefusal[]): string {
  const clis = new Map<string, string[]>()
  for (const { cli, why } of refused) clis.set(why, [...clis.get(why) ?? [], sessionCliLabel(cli)])
  return [...clis].map(([why, labels]) => labels.join(', ') + ': ' + why).join('. ')
}

export function autoChoiceText(rank: AutoRank, reason: string): string {
  return `Auto chose ${sessionCliLabel(rank.cli)} (${reason})`
}
