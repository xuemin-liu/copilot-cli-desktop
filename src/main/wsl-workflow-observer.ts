// Linux only. Return evidence for a single managed conversation, never its prompt or transcript.
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isForkSessionId } from './copilot-rpc.js'
import { SessionActivityTracker } from './session-activity.js'
import { SessionBindingReader } from './session-binding.js'
import { copilotSessionRoot } from './session-fork.js'
import { visitSessionHistoryLines } from './session-history.js'
import { linuxLaunchPid } from './switch-history.js'
import { copilotFolder, worksInFolder } from './wsl-copilot-folder.js'

export interface ConversationProof {
  owner: string
  offset: number
  digest: string | null
  activity: 'idle' | 'working' | null
  failed: boolean
}

export async function observeConversation(root: string, id: string, launch: string): Promise<ConversationProof | null> {
  if (!isForkSessionId(id) || !isForkSessionId(launch)) return null
  const pid = await linuxLaunchPid(launch)
  const store = copilotSessionRoot(process.env)
  const owner = new SessionBindingReader(store,pid)
  const binding = await owner.read(id,id)
  if (binding.kind !== 'bound' || binding.sessionId !== id || !binding.deliveryReady) return null
  const path = join(store,id,'events.jsonl')
  const file = await lstat(path)
  if (!file.isFile()) return null
  const tracker = new SessionActivityTracker()
  let digest: string | null = null, offset = -1, failed = false
  const snapshot = await visitSessionHistoryLines(path,(line,at) => {
    const event = JSON.parse(line)
    if (event.agentId || event.data?.parentToolCallId) return
    if (event.type === 'user.message') {
      offset = at
      digest = typeof event.data?.content === 'string' ? createHash('sha256').update(event.data.content).digest('hex') : null
      failed = false
      tracker.reset()
    }
    if (['abort','session.error','session.shutdown'].includes(event.type)) failed = true
    tracker.consume(line)
  })
  const folder = await copilotFolder(store,id)
  const live = await owner.read(id,id)
  const latest = await lstat(path)
  if (!folder || !await worksInFolder(root,folder) || snapshot.completeBytes !== latest.size || latest.dev !== file.dev
    || latest.ino !== file.ino || live.kind !== 'bound' || live.ownerPid !== binding.ownerPid || !live.deliveryReady
    || live.sessionId !== id || await linuxLaunchPid(launch) !== pid) return null
  return { owner: [pid,live.ownerPid,file.dev,file.ino].join(':'), offset, digest, activity: tracker.activity, failed }
}
