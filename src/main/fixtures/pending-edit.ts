import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readPendingEdit } from '../pending-edit-reader.js'

export const before = 'orange\nlime\napple\n'
export const after = 'orange\nplum\napple\n'
const turnId = 'turn-1', toolCallId = 'call-edit'
export const stamp = () => new Date().toISOString()
export function record(type: string, data: object) {
  return { id: randomUUID(), type, timestamp: stamp(), data }
}
export const encode = (records: object[]) => records.map(event => JSON.stringify(event) + '\n').join('')

export async function pendingEditFixture(dir: string, root = join(dir, 'repo'), project = root, id: string = randomUUID()) {
  const requestId = randomUUID()
  const store = join(dir, 'session-state'), directory = join(store, id)
  const file = join(root, 'sample.txt')
  const log = join(directory, 'events.jsonl'), workspace = join(directory, 'workspace.yaml')
  await mkdir(root, { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(file, before)
  await writeFile(workspace, 'cwd: ' + JSON.stringify(root) + '\n')
  await writeFile(join(directory, 'inuse.7701.lock'), '')
  const source = { store, root, project, id, since: Date.now() - 10_000, owns: async (pid: number) => pid === 7701 }
  const start = record('session.start', {
    sessionId: id, producer: 'copilot-agent', startTime: stamp(), context: { cwd: root },
  })
  const turn = record('assistant.turn_start', { turnId })
  const change = { before: { path: file, content: before }, after: { path: file, content: after } }
  const write = { kind: 'write', toolCallId, fileName: file, fileEdits: [change], newFileContents: after }
  const args = { path: file, old_str: 'lime', new_str: 'plum' }
  const tool = record('tool.execution_start', { toolCallId, turnId, toolName: 'edit', arguments: args })
  const data = { permissionMode: 'manual', agentMode: 'interactive', ownerSessionId: id, requestId,
    assistedApprovalAssessment: { status: 'not-run', reason: 'inactive' },
    approvalPolicy: { hostAutoApprovalAllowed: true, canAcceptAssistedApproval: false },
    permissionRequest: write, promptRequest: write }
  const pending = { ...record('permission.requested', data), parentId: tool.id }
  const events = [start, turn, tool, pending]
  const read = () => readPendingEdit(source)
  const replace = async (rows: object[]) => { await writeFile(log, encode(rows)); return read() }
  await writeFile(log, encode(events))
  return { id, requestId, root, file, directory, workspace, source, start, turn, tool, args,
    change, write, data, pending, events, log, read, replace }
}
