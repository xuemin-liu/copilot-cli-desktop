// Runs only in the dedicated Linux relay. Event log contents never cross into Windows.
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isForkSessionId } from './copilot-rpc.js'
import { joinRequest } from './meeting.js'
import { MEETING_MARKER_PREFIX } from './meeting-messages.js'
import { ownedProcessIds } from './process-tree.js'
import { SessionActivityTracker } from './session-activity.js'
import { SessionBindingReader } from './session-binding.js'
import { storedSessionCwd } from './session-catalog.js'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import type { WslMeetingRequest } from './wsl-protocol.js'

type Join = Extract<WslMeetingRequest, { command: 'join' }>

async function logIdentity(path: string) {
  const info = await lstat(path)
  if (!info.isFile()) throw new Error('Not a regular Copilot log.')
  return { dev: info.dev, ino: info.ino, size: info.size }
}

/** Only a request recorded after this launch is eligible. A large tool result can separate it from the end of the log. */
export class WslJoinLog {
  private file: Awaited<ReturnType<typeof logIdentity>> | undefined
  private offset = 0
  private readonly activity = new SessionActivityTracker()
  private prompt: Join | null = null

  constructor(private readonly path: string) {}

  async snapshot(): Promise<void> {
    try {
      this.file = await logIdentity(this.path)
      this.offset = this.file.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  async checkIdentity(): Promise<void> {
    const info = await logIdentity(this.path)
    if (this.file && (info.dev !== this.file.dev || info.ino !== this.file.ino || info.size < this.file.size)) {
      throw new Error('The Linux session log changed. Restart the tab.')
    }
    this.file = info
  }

  async latest(): Promise<Join | null> {
    await this.checkIdentity()
    const snapshot = await visitSessionHistoryLines(this.path, (line, offset) => {
      const event = JSON.parse(line)
      if (!event || typeof event.type !== 'string') throw new Error('Malformed session event.')
      if (event.agentId || event.data?.parentToolCallId) return
      if (event.type === 'user.message') {
        const content = event.data?.content
        const request = typeof content === 'string' && !content.startsWith(MEETING_MARKER_PREFIX) && joinRequest(content)
        this.prompt = request ? { command: 'join', ...request, offset } : null
        this.activity.reset()
      }
      if (this.activity.consume(line) === 'idle' || event.type === 'session.error' || event.type === 'abort'
        || event.type === 'session.shutdown' || event.type === 'session.resume' || event.type === 'session.start'
        || (event.type === 'assistant.message' && event.data?.phase === 'final_answer')) this.prompt = null
    }, { offset: this.offset, limitFromOffset: true, allowPartial: true, allowEmpty: true })
    await this.checkIdentity()
    this.offset = snapshot.completeBytes
    if (snapshot.completeBytes !== snapshot.size || snapshot.size !== this.file?.size) return null
    return this.activity.activity === 'working' ? this.prompt : null
  }
}

export class LinuxMeetingBinding {
  private readonly store = copilotSessionRoot(process.env)
  private readonly log: WslJoinLog
  private owner: SessionBindingReader | undefined

  constructor(private readonly cwd: string, private readonly id: string) {
    if (!isForkSessionId(id)) throw new Error('Invalid Copilot session ID.')
    this.log = new WslJoinLog(join(this.store, id, 'events.jsonl'))
  }

  snapshot(): Promise<void> { return this.log.snapshot() }

  async verify(launchPid: number, callerPid: number, sessionId: unknown, joining: boolean): Promise<Join | null> {
    if (sessionId !== this.id || !Number.isSafeInteger(launchPid) || launchPid <= 1
      || !Number.isSafeInteger(callerPid) || callerPid <= 1 || await realpath(this.cwd) !== this.cwd) {
      throw new Error('This is not the launched WSL conversation.')
    }
    // A fast shell tool can run just before the CLI flushes the first log and in-use lock.
    const deadline = Date.now() + 2500
    do {
      const owner = this.owner ?? new SessionBindingReader(this.store, launchPid)
      const binding = await owner.read(this.id, this.id)
      if (binding.kind === 'bound') {
        this.owner = owner
        if (!(await ownedProcessIds(binding.ownerPid)).has(callerPid) || await storedSessionCwd(this.store, this.id) !== this.cwd) {
          throw new Error('The WSL meeting caller does not belong to this session.')
        }
        if (!joining) {
          await this.log.checkIdentity()
          return null
        }
        const prompt = await this.log.latest()
        if (prompt) return prompt
      }
      await delay(100)
    } while (Date.now() < deadline)
    throw new Error('Ask to join in a new message in the launched WSL conversation.')
  }
}
