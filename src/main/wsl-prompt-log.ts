// Linux relay only. Never send raw events, prompts, answers or parser errors to the host.
import { createHash } from 'node:crypto'
import { MeetingTurnReader, promptFirstLine } from './meeting-turns.js'
import { SessionActivityTracker } from './session-activity.js'
import { parsePermissionChangedEvent } from './permission-modes.js'
import { markerInFinal } from './keep-going.js'
import { visitSessionHistoryLines } from './session-history.js'
import type { WslPromptStatus } from './wsl-protocol.js'

export class WslPromptLog {
  private readonly activity = new SessionActivityTracker()
  private readonly turns = new MeetingTurnReader()
  private cursor = 0
  private expected: string | undefined
  private watching = false
  private started = false
  private history: string | undefined
  private lastManualDigest?: string
  partial = false
  more = false
  ended = false
  private invalid = false
  private readonly status: WslPromptStatus = {
    identity: '', offset: 0, userMessages: 0, version: null, mode: null, idle: false,
    recorded: false, takeover: false, end: null, tool: false, done: false,
  }

  constructor(private readonly id: string, private readonly boundary: number, private readonly recovery = false) {}

  private arm(nonce?: string): void {
    this.expected = nonce
    this.watching = false
    delete this.status.interrupted
    Object.assign(this.status, { recorded: false, takeover: false, end: null, tool: false, done: false })
  }

  private consume = (line: string, offset: number): void => {
    const event = JSON.parse(line)
    if (typeof event?.type !== 'string') throw new Error('Invalid event')
    if (event.agentId || event.data?.parentToolCallId) return
    const status = this.status
    // Restart can reuse a saved session ID after its log has disappeared.
    // Only the original root start record identifies the history across resumes.
    if (event.type === 'session.start') {
      if (offset !== 0 || event.data?.sessionId !== this.id) throw new Error('Changed session')
      const started = event.data.startTime
      if (typeof started !== 'string' || !Number.isFinite(Date.parse(started))) throw new Error('Missing session start time')
      this.history = createHash('sha256').update(line).digest('hex')
    }
    if (event.type === 'session.start' || event.type === 'session.resume') {
      if (offset >= this.boundary) {
        if (this.started) throw new Error('Changed launch')
        this.started = true
        const version = event.data?.copilotVersion
        if (version !== undefined) {
          if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Unknown version')
          status.version = version
        }
      }
      // A resumed launch cannot complete the earlier interaction. Preserve the
      // receipt for explicit reconciliation, never the next answer as its result.
      if (this.recovery && this.watching && status.recorded) status.interrupted = true
      this.watching = false
    }
    if (event.type === 'session.permissions_changed') {
      status.mode = parsePermissionChangedEvent(line)
      if (!status.mode) throw new Error('Unknown permissions')
    }
    if (event.type === 'user.message') {
      if (this.started) status.userMessages = (status.userMessages ?? 0) + 1
      const cwd = this.activity.sessionCwd
      this.activity.reset()
      this.activity.sessionCwd = cwd
      status.idle = false
      this.watching = false
      if (typeof event.data?.content !== 'string') throw new Error('Invalid prompt')
      if (this.started) this.lastManualDigest = createHash('sha256').update(event.data.content.trim()).digest('hex')
      if (this.expected && !status.recorded && promptFirstLine(event.data.content) === this.expected && !status.takeover) {
        this.turns.expectExactDesktopPrompt(this.expected)
        status.recorded = true
        this.watching = true
      } else if (this.expected && (!this.recovery || status.recorded)) status.takeover = true
    }
    if (this.watching) this.turns.consume(line)
    const activity = this.activity.consume(line)
    if (activity !== undefined) status.idle = activity === 'idle'
    // A previous process exiting doesn't undo its last completed turn. A new
    // launch still needs its own start/resume record and live ownership proof.
    if (event.type === 'session.shutdown' && offset >= this.boundary) {
      this.ended = true
      status.idle = false
    }
    if (!this.watching || activity !== 'idle') return
    this.watching = false
    const turn = this.turns.finish()
    if (!turn?.interactionId || turn.nonce !== this.expected) {
      // Keep the receipt, but never attribute an uncorrelated answer.
      status.interrupted = true
      return
    }
    status.end = turn.end
    status.tool = turn.rootTool
    status.done = turn.end === 'final' && markerInFinal(turn.finalMessage)
  }

  async read(path: string, nonce?: string, manualDigest?: string) {
    this.more = this.partial = false
    if (this.invalid) return null
    if (this.recovery) {
      if (!this.cursor) this.arm(nonce)
      else if (nonce !== this.expected) throw new Error('Changed recovery prompt')
    }
    // A partial read that threw must never be replayed into the same state machine.
    this.invalid = true
    const snapshot = await visitSessionHistoryLines(path, this.consume, {
      offset: this.cursor, livePage: true, allowPartial: true, allowEmpty: true,
    })
    this.cursor = snapshot.completeBytes
    this.invalid = false
    this.more = snapshot.more === true
    this.partial = this.cursor !== snapshot.size
    if (this.partial || !this.started || !this.history) return null
    if (nonce !== this.expected) this.arm(nonce)
    const status = { ...this.status, offset: this.cursor }
    if (manualDigest && manualDigest === this.lastManualDigest) status.manualMatch = true
    return { status, cwd: this.activity.sessionCwd, history: this.history }
  }
}
