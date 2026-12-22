import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { selectionKey } from './wsl-local-review.js'
import type { WslCheckout } from './wsl-review-checkout.js'
import type { WslRevision } from './wsl-review-repo.js'

export interface ReviewChoice { label: string; checkout?: WslCheckout; remember?: boolean }

/** All button meanings are determined on Windows. Only an explicit code choice can permit a fetch. */
export function wslReviewDialog(request: { topic: string; requireCode?: boolean; changes: boolean; localReview?: LocalReview },
  revision: WslRevision | string, candidates: WslCheckout[], canRemember: boolean) {
  const local = request.localReview
  const choices: ReviewChoice[] = []
  const lines = [
    'The host may post rounds, retry these reviewers, propose closing and end this meeting without asking again. Restarting the tab ends the meeting.',
  ]
  if (local) {
    lines.push('Participants and their model providers receive the posts, staged, unstaged and combined patches, and only the selected new files. Desktop keeps a local record. Updates must use the same file selection. Fixes in WSL need separate authorization.',
      'Snapshot: ' + local.snapshot, 'Selected new files: ' + selectionKey(local))
  } else {
    lines.push(request.changes
      ? 'Participants and their model providers receive the posts and Linux Git patches, including new files, for this meeting. Desktop masks likely secrets but may miss some.'
      : 'Participants and their model providers receive the posts. Sending uncommitted changes requires separate permission.')
    if (!request.requireCode) {
      choices.push({ label: request.changes ? 'Posts and patches' : 'Posts only' })
      lines.push('Without code, reviewers start in empty folders.')
    }
  }
  // Native message boxes have limited room for buttons. Never pick a clone on the user's behalf.
  if (candidates.length > 4) lines.push('More than four Windows projects match. Close unused matches in Desktop to include code.')
  else if (!candidates.length || typeof revision === 'string') {
    lines.push(typeof revision === 'string' ? revision : 'No trusted matching Windows checkout is available.')
  } else {
    lines.push(local ? 'Reviewers get detached Windows checkouts. No fetch.'
      : 'Including code lets Desktop read the selected Windows project and fetch its origin branches if needed. Reviewers get detached checkouts.',
      revision.repository, 'Commit: ' + revision.head)
    for (const [index, checkout] of candidates.entries()) {
      const number = candidates.length > 1 ? String(index + 1) : ''
      lines.push((number ? number + '. ' : '') + checkout.project)
      if (checkout.privateHistory) lines.push('Username hidden. Each reviewer gets a private copy of the commit history.')
      else if (checkout.origin !== revision.repository) lines.push(checkout.origin)
      choices.push({ label: local ? 'Allow' : number ? 'Include code ' + number : 'Include code', checkout })
    }
    if (canRemember && !local && candidates.length === 1) {
      choices.push({ label: 'Always use this checkout', checkout: candidates[0]!, remember: true })
      lines.push('Always saves only checkout and fetch permission for this folder and repository for future Copilot reviews with Ask off. Patch permission is separate.')
    }
  }
  return { choices, scope: lines.join('\n'), message: local ? 'Allow this verified local review?' : 'Allow this WSL review meeting?' }
}
