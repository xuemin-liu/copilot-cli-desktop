import { MAX_MEETING_PATCH_CHARS, shareablePatch } from './meeting-messages.js'
import type { WslRevision } from './wsl-review-repo.js'
import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { validLocalReview } from './local-review-delivery.js'

/** Called inside the dialog queue. Only a waiting request can open the dialog. Once shown,
 * consent belongs to the same pending seat, even between the helper timeout and its retry. */
export async function askLocalSharing(wanted: () => boolean, current: () => boolean,
  show: () => Promise<boolean>): Promise<boolean | 'busy'> {
  if (!wanted()) return 'busy'
  return current() && await show() && current()
}

export function validWslLocalReview(value: unknown): value is LocalReview {
  if (!validLocalReview(value) || Object.keys(value).length !== 2) return false
  return new Set(value.untracked).size === value.untracked.length
    && value.untracked.every(path => !/[\p{Cc}\p{Cf}\\:\uFFFD]/u.test(path)
      && !path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))
    && JSON.stringify(value).length <= 256 * 1024
}

/** A Copilot reviewer reads a verified snapshot through its own helper. Every other reviewer needs the meeting tools. */
export function localReviewNeedsTools(reviewers: readonly { cli: string }[]): boolean {
  return reviewers.some(reviewer => reviewer.cli !== 'copilot')
}

/** Why this roster cannot review a verified WSL snapshot, or null when it can. */
export function wslLocalRosterProblem(reviewers: readonly { cli: string }[], toolsServed: boolean): string | null {
  return reviewers.length && (toolsServed || !localReviewNeedsTools(reviewers)) ? null
    : 'Verified WSL review needs configured reviewers, and Desktop meeting tools for Claude Code, Codex or Antigravity reviewers.'
}

export function selectionKey(local: LocalReview): string {
  return JSON.stringify([...local.untracked].sort())
}

export function matchesLocalRevision(live: WslRevision | string, approved: WslRevision): boolean {
  return typeof live !== 'string' && live.head === approved.head && live.repository === approved.repository
}

export function checkLocalAttachment(patch: string, head: string, selection: string): void {
  if (patch.length > MAX_MEETING_PATCH_CHARS || Buffer.byteLength(JSON.stringify(patch)) > 12 * 1024 * 1024
    || shareablePatch(patch) !== patch) throw new Error('The Linux snapshot cannot be shared intact.')
  // hostChanges checks the digest before handing us the worker response.
  const manifest = JSON.parse(patch.split('\n', 2)[1]!)
  const layer = manifest?.layers?.[3]
  if (manifest?.head !== head || layer?.name !== 'selected' || JSON.stringify(layer.paths) !== selection) {
    throw new Error('The Linux snapshot does not match the approved commit or selected files.')
  }
}

export function validVerification(name: string, offset: number, id: unknown): boolean {
  return name === 'changes' && offset === 0 && typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
}
