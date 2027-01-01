import { createHash } from 'node:crypto'
import { workspaceReviewerList, type ReviewerEntry, type ReviewerOverrides } from './reviewer-settings.js'
import type { SessionChatReviewer } from './session-chat-types.js'
import { sessionCliLabel } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

// Settings edits can reuse an ID. Bind a pick to the saved row and the defaults it inherits, independent of order.
function choice(profile: WorkspaceProfile, source: string, entry: ReviewerEntry) {
  const { id, cli, model, reasoningEffort } = entry
  const defaults = cli === 'copilot' ? profile.launch : profile.otherCli?.[cli]
  const effectiveModel = model ?? defaults?.model
  const effort = reasoningEffort ?? defaults?.reasoningEffort
  const key = createHash('sha256').update(JSON.stringify([
    profile.id, source, id, cli, model, reasoningEffort, effectiveModel, effort,
  ])).digest('hex')
  return { key, effectiveModel, effort }
}

export function chatReviewerChoices(profile: WorkspaceProfile, global: readonly ReviewerEntry[]): SessionChatReviewer[] {
  const { entries, source } = workspaceReviewerList(profile, global)
  const ordinals = new Map<string, number>()
  return entries.map(entry => {
    const { key, effectiveModel, effort } = choice(profile, source, entry)
    const ordinal = (ordinals.get(entry.cli) ?? 0) + 1
    ordinals.set(entry.cli, ordinal)
    const repeated = entries.some(other => other !== entry && other.cli === entry.cli)
    const name = sessionCliLabel(entry.cli) + (repeated ? ` ${ordinal}` : '')
    // The launch-time model catalog can reject an inherited effort and use the model default instead.
    const effortLabel = entry.reasoningEffort === 'default' ? 'model default effort'
      : entry.reasoningEffort ? `${entry.reasoningEffort} effort`
      : effort && effort !== 'default' ? 'workspace effort' : undefined
    const detail = [effectiveModel || 'Workspace default', effortLabel].filter(Boolean).join(', ')
    return { key, label: `${name} (${detail})` }
  })
}

/** Only main can supply launch settings. An omitted key keeps the normal full-list path. */
export function chatReviewerOverride(profile: WorkspaceProfile, global: readonly ReviewerEntry[], key: unknown): ReviewerOverrides | undefined {
  if (key === undefined) return undefined
  const { entries, source } = workspaceReviewerList(profile, global)
  const selected = entries.find(entry => choice(profile, source, entry).key === key)
  if (!selected) throw new Error('The selected reviewer is no longer available. Choose who to chat with again.')
  const { id: _id, ...settings } = selected
  return [settings]
}
