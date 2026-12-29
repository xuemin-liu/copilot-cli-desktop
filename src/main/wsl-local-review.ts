import { MAX_MEETING_PATCH_CHARS, shareablePatch } from './meeting-messages.js'
import { fullCommit, type WslRevision } from './wsl-review-repo.js'
import { localSnapshotId, type LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import type { CodePin, LinuxReviewPin, LinuxReviewTurn } from './wsl-protocol.js'
import type { GuestDeps, GuestMailbox, GuestSeat } from './meeting-guests.js'
import type { SessionChatView } from './session-chat-types.js'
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

export function selectionKey(local: LocalReview): string {
  return JSON.stringify([...local.untracked].sort())
}

export function matchesLocalRevision(live: WslRevision | string, approved: WslRevision): boolean {
  return typeof live !== 'string' && live.head === approved.head && live.repository === approved.repository
}

export function checkLocalAttachment(patch: string, head: string, selection: string, index?: string): void {
  if (patch.length > MAX_MEETING_PATCH_CHARS || Buffer.byteLength(JSON.stringify(patch)) > 12 * 1024 * 1024
    || shareablePatch(patch) !== patch) throw new Error('The Linux snapshot cannot be shared intact.')
  // hostChanges checks the digest before handing us the worker response.
  const manifest = JSON.parse(patch.split('\n', 2)[1]!)
  const layer = manifest?.layers?.[3]
  if (manifest?.head !== head || (index && manifest.index !== index) || layer?.name !== 'selected' || JSON.stringify(layer.paths) !== selection) {
    throw new Error('The Linux snapshot does not match the approved commit or selected files.')
  }
}

// A detached meeting can continue on its approved commit. An unattended
// patch or delivery still depends on the host being at that exact revision.
export function meetingHeadChange(code: CodePin, live: CodePin, requireSameHead: boolean) {
  if (live.identity !== code.identity || live.repository !== code.repository || live.actorId !== code.actorId
    || (requireSameHead && live.head !== code.head)) {
    throw new Error('The Linux repository or revision changed. Start a new meeting.')
  }
  return live.head === code.head ? undefined : live.head
}

export interface LinuxMeeting {
  code: CodePin | null
  chatHistory?(): SessionChatView | undefined
  validate(attaching?: boolean): Promise<string | void>
}

/** Each Linux turn starts fresh. Use recent messages, even after the on-disk transcript hits its limit. */
export function linuxChatHistory(chat: SessionChatView): string {
  const history = chat.messages.map(m => JSON.stringify([m.kind, m.author, m.text])).join('\n')
  const limit = 48 * 1024
  return (chat.earlierMessages || history.length > limit ? 'Earlier messages omitted.\n' : '') + history.slice(-limit)
}

export class LinuxReview {
  host?: GuestSeat
  readonly selection: string
  constructor(readonly pin: LinuxReviewPin, private readonly opening: LocalReview,
    readonly current: () => boolean, private readonly read: (local: LocalReview) => Promise<LinuxReviewPin>) {
    if (!fullCommit(pin?.head) || !/^[a-f0-9]{64}$/.test(pin.identity) || !/^[a-f0-9]{64}$/.test(pin.index)) {
      throw new Error('Cannot verify the Linux repository and index. Reopen the WSL workspace.')
    }
    this.selection = selectionKey(opening)
  }

  async validate(local: LocalReview, changes?: string) {
    if (!this.current() || selectionKey(local) !== this.selection) throw new Error('Review permission or selection changed. Start again.')
    if (changes !== undefined) {
      if (localSnapshotId(changes) !== local.snapshot) throw new Error('The verified snapshot is incomplete or stale.')
      checkLocalAttachment(changes, this.pin.head, this.selection, this.pin.index)
    }
    const live = await this.read(local)
    if (!this.current() || live.identity !== this.pin.identity || live.head !== this.pin.head || live.index !== this.pin.index) {
      throw new Error('The Linux repository, HEAD, index or review permission changed. Start a new review.')
    }
  }

  attached(mailbox: GuestMailbox): LocalReview {
    const snapshot = this.host && mailbox.localReview.snapshot(this.host)
    if (!snapshot || !this.current() || this.host?.closed !== null) throw new Error('The Linux review is no longer active.')
    return { snapshot, untracked: this.opening.untracked }
  }
}

/** Only Desktop holds this guest seat. No helper or MCP token is issued to the CLI.
 * The worker consumes one complete attachment, so it earns a single full-range page
 * only after stdin, completion, freshness and the outstanding delivery all agree. */
export async function driveLinuxReviewer(mailbox: GuestMailbox, deps: GuestDeps, guest: GuestSeat, review: LinuxReview | LinuxMeeting,
  signal: AbortSignal, current: () => boolean, run: (turn: LinuxReviewTurn, roundTimeoutMinutes?: number) => Promise<string>) {
  const active = () => !signal.aborted && guest.closed === null && current()
  let changes = '', previous = ''
  while (active()) {
    if (!await mailbox.wait(guest.id, 30_000, signal) || !active()) continue
    const delivery = mailbox.take(guest.id)
    if (!delivery) continue
    const { kind, round, meetingId } = delivery
    if (kind !== 'post' && kind !== 'discussion' && kind !== 'vote') throw new Error('Unexpected reviewer delivery.')
    const local = 'code' in review ? undefined : review.attached(mailbox)
    const post = await deps.material(meetingId, 'post', round)
    if (!post) throw new Error('The review post is missing.')
    let transcript: string | null = null
    let changesRound = 0
    const earlierPatches: { round: number; patch: string }[] = []
    const chat = 'code' in review && review.chatHistory
    if (chat) {
      const view = chat()
      if (!view || view.id !== meetingId || view.round !== round || kind === 'vote') throw new Error('This chat question is no longer available.')
      transcript = linuxChatHistory(view)
    } else if (!local) {
      // Each CLI starts fresh. The transcript includes the topic and every
      // post and reply up to the meeting limit, but only names patch files.
      transcript = await deps.material(meetingId, 'transcript', round)
      if (!transcript) throw new Error('Meeting history is unavailable. Retry the reviewer.')
      changes = ''
      let remaining = MAX_MEETING_PATCH_CHARS
      for (let i = round; i > 0 && active(); i--) {
        const patch = await deps.material(meetingId, 'changes', i)
        if (!patch?.trim()) continue
        if (!changesRound) {
          changes = patch
          changesRound = i
        } else if (patch.length <= remaining) {
          earlierPatches.push({ round: i, patch })
        } else {
          earlierPatches.push({ round: i, patch: 'Earlier patches omitted at the meeting size limit. Report this coverage gap.' })
          break
        }
        remaining -= patch.length
      }
    } else if (kind === 'post') changes = await deps.material(meetingId, 'changes', round) ?? ''
    // Follow-up posts may refer to a peer's objection even without discussion.
    // A replacement reviewer has no local history, so use the shared record.
    const replies = kind === 'post' && (local || chat || round === 1) ? previous
      : await deps.material(meetingId, 'replies', kind === 'discussion' ? round : round - 1)
    if (replies === null) throw new Error('Missing review replies. Start a fresh round.')
    const validate = () => 'code' in review ? review.validate() : review.validate(local!, changes)
    const hostHead = await validate()
    const pending = () => active() && mailbox.given(guest.id) === delivery
      && ('code' in review || review.attached(mailbox).snapshot === local!.snapshot)
    if (!pending()) continue
    const reply = await run({ kind, round, post, replies, changes, snapshot: local?.snapshot ?? '',
      // Only seats that answered this round receive its discussion.
      ...(kind === 'discussion' ? { ownReview: previous } : {}),
      ...(hostHead ? { hostHead } : {}),
      ...(delivery.deferral ? { deferral: true } : {}),
      ...(chat ? { mode: 'chat', transcript: transcript! }
        : transcript ? { mode: 'meeting', transcript, earlierPatches, ...(changesRound ? { changesRound } : {}) } : {}) },
      delivery.roundTimeoutMinutes)
    if (!pending()) continue
    await validate()
    if (!pending() || mailbox.answer(guest.id) !== delivery) continue
    if (local && kind === 'post') {
      mailbox.localReview.page(guest, round, changes, 0, changes.length)
      mailbox.localReview.reply(guest, round)
    }
    previous = reply
    deps.turnCompleted(guest, delivery, reply)
  }
}

export function validVerification(name: string, offset: number, id: unknown): boolean {
  return name === 'changes' && offset === 0 && typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
}
