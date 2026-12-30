// Runs only in the dedicated Linux relay. Event log contents never cross into Windows.
import { createHash } from 'node:crypto'
import { WslPromptLog } from './wsl-prompt-log.js'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isForkSessionId } from './copilot-rpc.js'
import { joinRequest } from './meeting.js'
import { prReviewAndFixRequest } from './pr-temp-reviewers.js'
import { MEETING_MARKER_PREFIX } from './meeting-messages.js'
import { ownedProcessIds } from './process-tree.js'
import { SessionActivityTracker } from './session-activity.js'
import { SessionBindingReader } from './session-binding.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import { copilotFolder, worksInFolder } from './wsl-copilot-folder.js'
import { WslCommandError } from './wsl-meeting-commands.js'
import { WSL_INVITATION_PREFIX, wslInvitationPrompt, type WslDesktopProof, type WslHostPrompt, type WslMeetingRequest } from './wsl-protocol.js'
import { prLoopRequest, prQueueRequest } from './pr-loop-request.js'

type Join = Extract<WslMeetingRequest, { command: 'join' }>
type Accept = Extract<WslMeetingRequest, { command: 'accept' }>

function hostPrompt(content: string, offset: number): WslHostPrompt {
  const first = content.trimStart().split(/\r?\n/, 1)[0]!
  if (/^\/deliver-pr(?=\s|$)/i.test(first)) return { intent: 'deliver-pr', offset }
  if (/^(?:[/$]co-work(?:\s|$)|(?:please\s+)?(?:start|host|open)\s+(?:a\s+)?co-work meeting\b)/i.test(first)) return { intent: 'co-work', offset }
  if (/^\/review-and-fix-local(?=\s|$)/i.test(first)) return { intent: 'review-and-fix-local', offset }
  if (/^\/review-meeting(?=\s|$)/i.test(first)) return { intent: 'review-meeting', offset }
  if (/^\/host-meeting(?=\s|$)/i.test(first)) return { intent: 'host-meeting', offset }
  const asked = prReviewAndFixRequest(content)
  if (asked && !/[?#%\\\s]/.test(asked.prUrl ?? '')) return { intent: 'review-and-fix-pr', offset, asked }
  const loop = prQueueRequest(content) ?? prLoopRequest(content)
  return { intent: 'other', offset, ...(loop ? { loop } : {}) }
}

async function logIdentity(path: string) {
  // Adjacent file IDs can round to the same number. Only the byte offset needs to be numeric.
  const info = await lstat(path, { bigint: true })
  if (!info.isFile()) throw new Error('Not a regular Copilot log.')
  if (info.size < 0n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Copilot log size.')
  return { dev: info.dev, ino: info.ino, size: Number(info.size) }
}

/** Only a request recorded after this launch is eligible. A large tool result can separate it from the end of the log. */
export class WslJoinLog {
  private file: Awaited<ReturnType<typeof logIdentity>> | undefined
  private offset = 0
  private readonly activity = new SessionActivityTracker()
  private prompt: { join: Join | null; host: WslHostPrompt | null; accept?: Accept } | null = null

  constructor(private readonly path: string) {}

  async snapshot(): Promise<void> {
    try {
      this.file = await logIdentity(this.path)
      this.offset = this.file.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  get size(): number { return this.file?.size ?? 0 }

  async checkIdentity(): Promise<void> {
    const info = await logIdentity(this.path)
    if (this.file && (info.dev !== this.file.dev || info.ino !== this.file.ino || info.size < this.file.size)) {
      throw new Error('The Linux session log changed. Restart the tab.')
    }
    this.file = info
  }

  async latest(): Promise<Join | null> {
    return (await this.active())?.join ?? null
  }

  async active() {
    await this.checkIdentity()
    const snapshot = await visitSessionHistoryLines(this.path, (line, offset) => {
      const event = JSON.parse(line)
      if (!event || typeof event.type !== 'string') throw new Error('Malformed session event.')
      if (event.agentId || event.data?.parentToolCallId) return
      if (event.type === 'user.message') {
        const content = event.data?.content
        this.prompt = null
        if (typeof content === 'string' && content.trim() && !content.trimStart().startsWith(MEETING_MARKER_PREFIX)) {
          // Even a damaged or expired invitation cannot authorize an ordinary join or a host action.
          const text = content.trim()
          if (text.startsWith(WSL_INVITATION_PREFIX)) {
            const invitation = text.slice(WSL_INVITATION_PREFIX.length, WSL_INVITATION_PREFIX.length + 32)
            if (/^[a-f0-9]{32}$/.test(invitation) && text === wslInvitationPrompt(invitation)) {
              this.prompt = { join: null, host: null, accept: { command: 'accept', invitation, offset } }
            }
          } else {
            const request = joinRequest(content)
            this.prompt = { join: request ? { command: 'join', ...request, offset } : null, host: hostPrompt(content, offset) }
          }
        }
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
  private readonly log: WslJoinLog | null
  private owner: SessionBindingReader | undefined

  constructor(private readonly cwd: string, private readonly id: string | null, cli: SessionCli = 'copilot') {
    if (!SESSION_CLIS.includes(cli) || (id !== null && !isForkSessionId(id)) || (cli === 'copilot' && !id)) {
      throw new Error('Invalid WSL launch identity.')
    }
    this.log = cli === 'copilot' && id ? new WslJoinLog(join(this.store, id, 'events.jsonl')) : null
  }

  private monitor?: WslPromptLog
  private recovery?: { nonce: string; reader: WslPromptLog }
  private sender?: SessionBindingReader
  private boundary = 0
  private desktopLog?: WslPromptLog
  private desktopOwner?: SessionBindingReader

  async snapshot(): Promise<void> {
    await this.log?.snapshot()
    this.boundary = this.log?.size ?? 0
  }

  /** The toolbar has no helper PID. Recheck the actual launch and unique root even here, and after
   * an approval or queue wait. The log reader also detects a resume back to the original ID. */
  async desktopProof(pid: number, launchId: string): Promise<WslDesktopProof> {
    if (!this.log || !this.id || !isForkSessionId(launchId) || !process.getuid) return 'changed'
    const deadline = Date.now() + 2000 // Leave room in the three-second host read for the reply.
    const reader = this.desktopLog ??= new WslPromptLog(this.id, this.boundary)
    const path = join(this.store, this.id, 'events.jsonl')
    for (let attempt = 0; attempt < 32 && Date.now() < deadline; attempt++) {
      // Drain history pages without repeatedly scanning the store. Verify ownership again before
      // the final read, so appends during that scan are included in the same proof.
      const fresh = attempt === 0 || !reader.more
      if (fresh) {
        const owner = await this.desktopLaunch(pid, launchId, this.id)
        if (owner !== 'current') return owner
      }
      try {
        await this.log.checkIdentity()
        const result = await reader.read(path)
        if (reader.ended) return 'changed'
        await this.log.checkIdentity()
        if (fresh && result?.status.offset === this.log.size) return 'current'
        if (!result && !reader.partial) break
      } catch {
        // A replaced log or a second start/resume record ends this launch even if the same ID returns.
        return 'changed'
      }
      // Advance immediately on a page or new bytes, but give a torn final record time to finish.
      if (reader.partial && !reader.more) await delay(25)
    }
    return 'unavailable'
  }

  private async desktopLaunch(pid: number, launchId: string, id: string): Promise<WslDesktopProof> {
    const env = await readFile('/proc/' + pid + '/environ', 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    if (!env.split('\0').includes('COPILOT_DESKTOP_LAUNCH=' + launchId + ':' + pid)
      || await realpath(this.cwd) !== this.cwd) return 'changed'
    const owner = this.desktopOwner ?? new SessionBindingReader(this.store, pid)
    const binding = await owner.read(id, id, true)
    if (binding.kind !== 'bound') {
      // Before the first prompt the CLI may not have a lock yet. A pinned owner losing it ends access.
      return owner.diagnostic.ownerPid !== null && binding.kind === 'unknown' ? 'changed' : 'unavailable'
    }
    this.desktopOwner = owner
    if (binding.sessionId !== id || binding.retained || (this.owner && this.owner.diagnostic.ownerPid !== binding.ownerPid)) return 'changed'
    if (!binding.deliveryReady) return 'unavailable'
    const folder = await copilotFolder(this.store, id)
    return folder && await worksInFolder(this.cwd, folder) ? 'current' : 'changed'
  }

  async probe(pid: number, launchId: string, request: import('./wsl-protocol.js').WslProbe) {
    if (!this.log || !this.id || !isForkSessionId(launchId) || !process.getuid) return null
    const env = await readFile('/proc/' + pid + '/environ', 'utf8')
    if (!env.split('\0').includes('COPILOT_DESKTOP_LAUNCH=' + launchId + ':' + pid)) return null
    const dir = join(this.store, this.id)
    if (!(await lstat(dir)).isDirectory() || await realpath(this.cwd) !== this.cwd) return null
    const workspace = await lstat(join(dir, 'workspace.yaml')).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (workspace && !workspace.isFile()) return null
    await this.log.checkIdentity()
    let reader: WslPromptLog
    if (request.recover) {
      if (!request.nonce) return null
      reader = this.recovery?.nonce === request.nonce ? this.recovery.reader : new WslPromptLog(this.id, this.boundary, true)
      // Preserve only an unfinished scan for this launch and exact prompt.
      delete this.recovery
    } else reader = this.monitor ??= new WslPromptLog(this.id, this.boundary)
    const result = await reader.read(join(dir, 'events.jsonl'), request.nonce, request.manualDigest)
    if (reader.partial) {
      await this.log.checkIdentity()
      if (request.recover && request.nonce) this.recovery = { nonce: request.nonce, reader }
      return reader.more ? 'more' as const : 'partial' as const
    }
    if (!result?.cwd || await realpath(result.cwd) !== this.cwd) return null
    const folder = await copilotFolder(this.store, this.id)
    if (!folder || await realpath(folder) !== this.cwd) return null
    const owner = this.sender ?? new SessionBindingReader(this.store, pid)
    const bound = await owner.read(this.id, this.id, request.fresh || request.recover)
    if (bound.kind !== 'bound' || bound.sessionId !== this.id || !bound.deliveryReady) return null
    this.sender = owner
    await this.log.checkIdentity()
    if (result.status.offset !== this.log.size) return 'partial' as const
    const identity = createHash('sha256').update(JSON.stringify([process.getuid(), this.store, this.id, result.history])).digest('hex')
    return { ...result.status, identity }
  }

  /** Only that the caller runs in the launched process tree, whatever conversation or folder it works in now. */
  async verifyCaller(launchPid: number, callerPid: number): Promise<void> {
    if (!Number.isSafeInteger(launchPid) || launchPid <= 1 || !Number.isSafeInteger(callerPid) || callerPid <= 1
      || callerPid === launchPid || !(await ownedProcessIds(launchPid)).has(callerPid)) {
      throw new Error('The WSL meeting caller does not belong to this session.')
    }
  }

  async verify(launchPid: number, callerPid: number, sessionId: unknown, need: 'host' | 'join' | 'accept' | null): Promise<Join | Accept | WslHostPrompt | null> {
    if (!Number.isSafeInteger(launchPid) || launchPid <= 1
      || !Number.isSafeInteger(callerPid) || callerPid <= 1 || await realpath(this.cwd) !== this.cwd) {
      throw new Error('This is not the launched WSL conversation.')
    }
    if (!this.log) {
      if (need === 'accept') throw new WslCommandError('This CLI cannot accept a direct invitation. Stop here.')
      // Other CLIs can discover their id after launch. Never consult Copilot logs for them or
      // authorize a user intent on their behalf. Desktop confirms privileged actions separately.
      await this.verifyCaller(launchPid, callerPid)
      return need ? { intent: 'confirm', offset: 0 } : null
    }
    if (!this.id || sessionId !== this.id) throw new Error('This is not the launched Copilot session.')
    // A fast shell tool can run just before the CLI flushes the first log and in-use lock.
    const deadline = Date.now() + 2500
    do {
      const owner = this.owner ?? new SessionBindingReader(this.store, launchPid)
      const binding = await owner.read(this.id, this.id)
      if (binding.kind === 'bound') {
        this.owner = owner
        if (!(await ownedProcessIds(binding.ownerPid)).has(callerPid)) {
          throw new Error('The WSL meeting caller does not belong to this session.')
        }
        // Reviews and patches come from the launch folder. Working in another checkout would present the wrong one.
        const folder = await copilotFolder(this.store, this.id)
        if (folder === null || !await worksInFolder(this.cwd, folder)) {
          throw new WslCommandError('This session no longer works in the folder Desktop started it in. Ask the person to enter /cwd '
            + this.cwd + ' or to restart this tab, then ask again in a new message.')
        }
        if (!need) {
          await this.log.checkIdentity()
          return null
        }
        const active = await this.log.active()
        if (active?.accept && need !== 'accept') throw new WslCommandError('This invitation only permits accept. Do not start or join by ID.')
        const prompt = active?.[need]
        if (prompt) return prompt
      }
      await delay(100)
    } while (Date.now() < deadline)
    if (need === 'accept') throw new WslCommandError('No active invitation for this conversation. Stop and ask the host to retry in Desktop.')
    throw new Error('Ask for this action in a new message in the launched WSL conversation.')
  }
}
