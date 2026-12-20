import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readSessionLogBoundary, SessionPermissionMonitor } from './session-permission-monitor.js'
import { mockSessionLogStat } from './fixtures/session-log-stat.js'
import { MeetingTurnReader } from './meeting-turns.js'

test('a historical partial user record cannot become live merely because its newline arrives after attachment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-partial-history-'))
  const path = join(directory, 'events.jsonl')
  const old = JSON.stringify({ type: 'user.message', data: { content: 'old request', interactionId: 'old' } }) + '\n'
  const reader = new MeetingTurnReader()
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, () => {}, () => {}, (record, live, end) => reader.consume(record, live, end))
  try {
    await writeFile(path, old.slice(0, -3))
    await monitor.start()
    await appendFile(path, old.slice(-3))
    await monitor.poll()
    assert.equal(reader.answeringPerson, false)
    const next = JSON.stringify({ type: 'user.message', data: { content: '新 request', interactionId: 'new' } })
    await appendFile(path, next)
    const beforeNewline = monitor.captureRecordBoundary()
    assert.ok(beforeNewline)
    await appendFile(path, '\n')
    await monitor.poll()
    assert.equal(reader.diagnostic.currentInteractionId, 'new')
    const end = reader.activePersonPromptEnd
    assert.equal(end, Buffer.byteLength(old + next + '\n'))
    assert.equal(beforeNewline(end!), false, 'the record was incomplete when the boundary was captured')
    assert.equal(monitor.captureRecordBoundary()?.(end!), true)
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('replacing a log clears authorization and treats the replacement contents as history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-replaced-log-'))
  const path = join(directory, 'events.jsonl')
  const user = (id: string) => JSON.stringify({ type: 'user.message', data: { content: 'start a meeting', interactionId: id } }) + '\n'
  const reader = new MeetingTurnReader()
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, () => {}, () => {},
    (record, live) => reader.consume(record, live), true, reason => reader.reset(reason))
  try {
    await monitor.start()
    await writeFile(path, user('first'))
    await monitor.poll()
    assert.equal(reader.answeringPerson, true)
    const identity = monitor.checkpoint?.identity
    const boundary = monitor.captureRecordBoundary()
    assert.equal(boundary?.(1), true)
    await writeFile(join(directory, 'replacement.jsonl'), user('replacement-history'))
    await rename(join(directory, 'replacement.jsonl'), path)
    await monitor.poll()
    assert.notEqual(monitor.checkpoint?.identity, identity)
    assert.equal(boundary?.(1), false, 'a boundary cannot authorize records from a replacement log')
    assert.equal(reader.answeringPerson, false)
    assert.equal(reader.diagnostic.lastClearedCurrent?.reason, 'event-log-replaced')
    await appendFile(path, user('new'))
    await monitor.poll()
    assert.equal(reader.diagnostic.currentInteractionId, 'new')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('distinct log IDs that round to the same number invalidate receipts and replay the replacement as history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-log-id-'))
  const path = join(directory, 'events.jsonl')
  const log = mockSessionLogStat(t, path)
  const user = (id: string) => JSON.stringify({ type: 'user.message', data: { content: 'start a meeting', interactionId: id } }) + '\n'
  const reader = new MeetingTurnReader()
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, () => {}, () => {},
    (record, live) => reader.consume(record, live), true, reason => reader.reset(reason))
  try {
    await writeFile(path, user('history'))
    const initial = readSessionLogBoundary(path)
    assert.ok(initial)
    await monitor.start()
    await appendFile(path, user('live'))
    await monitor.poll()
    assert.equal(reader.diagnostic.currentInteractionId, 'live')
    assert.equal(monitor.matchesInitialBoundary(initial), true)
    const receipt = monitor.captureRecordBoundary()
    assert.equal(receipt?.(initial.size), true)

    const next = log.ino + 1n
    assert.equal(Number(next), Number(log.ino))
    await writeFile(path, user('history') + user('live') + user('replacement'))
    log.ino = next
    assert.equal(monitor.captureRecordBoundary(), null, 'a replacement is visible even before the next poll')
    await monitor.poll()
    assert.equal(monitor.matchesInitialBoundary(initial), false)
    assert.equal(receipt?.(initial.size), false)
    assert.equal(reader.diagnostic.lastClearedCurrent?.reason, 'event-log-replaced')
    assert.equal(reader.answeringPerson, false)
    await appendFile(path, user('after'))
    await monitor.poll()
    assert.equal(reader.diagnostic.currentInteractionId, 'after')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('a replacement publishes the final folder and mode without waiting for a live event', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-replay-'))
  const path = join(directory, 'events.jsonl')
  const replacement = join(directory, 'replacement.jsonl')
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const initial = line('session.start', { context: { cwd: 'old' } }) + line('session.permissions_changed', { mode: 'manual' })
  const modes: string[] = [], folders: Array<string | null> = [], live: boolean[] = []
  const monitor = new SessionPermissionMonitor(path, mode => modes.push(mode), 60_000, () => {}, () => {}, () => {},
    cwd => folders.push(cwd), (_record, isLive) => live.push(isLive))
  try {
    await writeFile(path, initial)
    await monitor.start()
    await writeFile(replacement, initial + line('session.resume', { context: { cwd: 'new' } })
      + line('session.permissions_changed', { mode: 'allow-all' })
      + line('user.message', { content: 'historical request' }))
    await rename(replacement, path)
    await monitor.poll()
    assert.deepEqual(folders, ['old', 'new'])
    assert.deepEqual(modes, ['manual', 'allow-all'])
    assert.ok(live.every(value => !value), 'all replacement records are history')

    await writeFile(replacement, '')
    await rename(replacement, path)
    await monitor.poll()
    assert.deepEqual(folders, ['old', 'new', null])
    await appendFile(path, line('session.start', { context: { cwd: 'later' } }))
    await monitor.poll()
    assert.equal(live.at(-1), true)
    assert.equal(folders.at(-1), 'later')
    assert.deepEqual(modes, ['manual', 'allow-all'], 'an empty replacement must not republish an old mode')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

for (const [type, data] of [
  ['session.resume', { context: { cwd: 'new' } }],
  ['session.permissions_changed', { mode: 'allow-all' }],
  ['user.message', { content: 'old request', interactionId: 'old' }],
  ['assistant.turn_start', { turnId: 'old' }],
] as const) {
  test(`a split ${type} in a replacement log applies only folder and permission changes`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'meeting-split-log-'))
    const path = join(directory, 'events.jsonl'), replacement = join(directory, 'replacement.jsonl')
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const initial = line('session.start', { context: { cwd: 'old' } }) + line('session.permissions_changed', { mode: 'manual' })
    const split = line(type, data)
    const modes: string[] = [], folders: Array<string | null> = [], activity: Array<string | null> = [], live: boolean[] = []
    const reader = new MeetingTurnReader()
    const monitor = new SessionPermissionMonitor(path, mode => modes.push(mode), 60_000, () => {}, value => activity.push(value),
      () => {}, cwd => folders.push(cwd), (record, isLive) => { live.push(isLive); reader.consume(record, isLive) },
      true, reason => reader.reset(reason))
    try {
      await writeFile(path, initial)
      await monitor.start()
      await writeFile(replacement, initial + split.slice(0, -5))
      await rename(replacement, path)
      await monitor.poll()
      const before = live.length
      await appendFile(path, split.slice(-5))
      await monitor.poll()
      assert.deepEqual(live.slice(before), [false])
      assert.equal(folders.at(-1), type === 'session.resume' ? 'new' : 'old')
      assert.equal(modes.at(-1), type === 'session.permissions_changed' ? 'allow-all' : 'manual')
      assert.equal(reader.answeringPerson, false)
      assert.ok(!activity.includes('working'))

      await appendFile(path, line('assistant.turn_start', { turnId: 'fresh' }))
      await monitor.poll()
      assert.deepEqual(live.slice(before), [false, true])
      assert.equal(activity.at(-1), 'working')
    } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
  })
}

test('non-files and unsafe byte sizes cannot establish a session log boundary', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-invalid-log-'))
  const path = join(directory, 'events.jsonl')
  const log = mockSessionLogStat(t, path)
  const monitor = new SessionPermissionMonitor(path, () => {})
  try {
    assert.equal(readSessionLogBoundary(directory), null)
    await assert.rejects(new SessionPermissionMonitor(directory, () => {}).start(), /regular file/)
    await writeFile(path, '')
    await monitor.start()
    log.size = BigInt(Number.MAX_SAFE_INTEGER) + 1n
    assert.equal(readSessionLogBoundary(path), null)
    await assert.rejects(new SessionPermissionMonitor(path, () => {}).start(), /size/)
    await assert.rejects(monitor.poll(), /size/)
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('a rebound monitor seeds history up to a saved byte boundary and consumes later records live without clearing their turn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-rebinding-cutoff-'))
  const path = join(directory, 'events.jsonl')
  const reader = new MeetingTurnReader()
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const history = line('user.message', { content: 'old request 中文', interactionId: 'old' })
    + line('assistant.turn_start', { turnId: 'old' }) + line('assistant.message', { content: 'Done' }) + line('assistant.turn_end', { turnId: 'old' })
  const request = line('user.message', { content: 'try again', interactionId: 'new' })
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, activity => { if (activity === 'idle') reader.finish() }, () => {}, () => {},
    (record, live) => reader.consume(record, live), Buffer.byteLength(history))
  try {
    await writeFile(path, history + request + line('assistant.turn_start', { turnId: 'new' }))
    await monitor.start()
    assert.equal(reader.answeringPerson, true)
    assert.equal(reader.diagnostic.currentInteractionId, 'new')
    assert.equal(monitor.position, Buffer.byteLength(history + request + line('assistant.turn_start', { turnId: 'new' })))
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('a truncated event log invalidates meeting authorization until another live user request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-log-reset-'))
  const path = join(directory, 'events.jsonl')
  const reader = new MeetingTurnReader()
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, () => {}, () => {},
    (record, live) => reader.consume(record, live), true, reason => reader.reset(reason))
  try {
    await monitor.start()
    await writeFile(path, line('user.message', { content: 'start a meeting', interactionId: 'first' }))
    await monitor.poll()
    assert.equal(reader.answeringPerson, true)
    await writeFile(path, line('user.message', { content: 'old', interactionId: 'old' }))
    await monitor.poll()
    assert.equal(reader.answeringPerson, false)
    assert.equal(reader.diagnostic.live, false, 'rewritten historical prompts cannot reauthorize the session')
    assert.equal(reader.diagnostic.lastClearedCurrent?.reason, 'event-log-truncated')
    await appendFile(path, line('user.message', { content: 'try to start the meeting again', interactionId: 'again' }))
    await monitor.poll()
    assert.equal(reader.answeringPerson, true)
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('oversized partial events invalidate activity, report one diagnostic, and recover at later complete turns', async () => {
  for (const replay of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), 'copilot-activity-gap-'))
    const path = join(directory, 'events.jsonl'), activity: Array<string | null> = [], diagnostics: string[] = []
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, message => diagnostics.push(message), value => activity.push(value))
    try {
      await writeFile(path, line('assistant.turn_start', { turnId: '1' }))
      if (!replay) {
        await monitor.start()
        await appendFile(path, line('assistant.turn_start', { turnId: '2' }))
        await monitor.poll()
        assert.deepEqual(activity, ['working'])
      }
      await appendFile(path, '{"type":"assistant.message","data":{"content":"PRIVATE_EVENT_CONTENT' + 'x'.repeat(8 * 1024 * 1024))
      if (replay) await monitor.start()
      else await monitor.poll()
      assert.deepEqual(activity, replay ? [] : ['working', null])
      assert.equal(diagnostics.length, 1)
      assert.match(diagnostics[0]!, /Skipped session event exceeding 8388608 bytes/)
      assert.ok(!diagnostics[0]!.includes('PRIVATE_EVENT_CONTENT'))
      await appendFile(path, 'more discarded bytes')
      await monitor.poll()
      assert.equal(diagnostics.length, 1)
      await appendFile(path, '"}}\n' + line('assistant.turn_end', { turnId: replay ? '1' : '2' }))
      await monitor.poll()
      assert.deepEqual(activity, replay ? [] : ['working', null], 'the turn after the gap must not revive stale activity')
      await appendFile(path, line('assistant.turn_start', { turnId: '3' }) + line('assistant.message', { content: 'Done' }) + line('assistant.turn_end', { turnId: '3' }))
      await monitor.poll()
      assert.deepEqual(activity.slice(-2), ['working', 'idle'])
    } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
  }
})

test('activity tails complete records, seeds only the final outcome, and reports unknown tool-turn outcomes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-activity-monitor-'))
  const path = join(directory, 'events.jsonl'), activity: string[] = []
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, (value) => activity.push(value ?? 'unknown'))
  try {
    await writeFile(path, line('assistant.turn_start', { turnId: 'old' }) + line('assistant.message', { content: 'Done' }) + line('assistant.turn_end', { turnId: 'old' }))
    await monitor.start()
    assert.deepEqual(activity, ['idle'])
    await appendFile(path, line('assistant.turn_start', { turnId: '1' }) + line('assistant.message', { content: '', toolRequests: [{}] }) + line('assistant.turn_end', { turnId: '1' }))
    await monitor.poll()
    assert.deepEqual(activity, ['idle', 'working', 'unknown'])
    const ending = line('assistant.turn_start', { turnId: '2' }) + line('assistant.message', { content: 'Done' }) + line('assistant.turn_end', { turnId: '2' })
    await appendFile(path, ending.slice(0, -2))
    await monitor.poll()
    assert.deepEqual(activity, ['idle', 'working', 'unknown', 'working'])
    await appendFile(path, ending.slice(-2))
    await monitor.poll()
    assert.deepEqual(activity, ['idle', 'working', 'unknown', 'working', 'idle'])
    await writeFile(path, line('assistant.turn_end', { turnId: '2' }))
    await monitor.poll()
    assert.equal(activity.at(-1), 'unknown')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('monitor seeds from bounded history and emits newly appended structured permission changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-permission-monitor-'))
  const path = join(directory, 'events.jsonl')
  try {
    await writeFile(path, '{"type":"session.permissions_changed","data":{"mode":"allow-all"}}\n')
    const modes: string[] = []
    const monitor = new SessionPermissionMonitor(path, (mode) => modes.push(mode), 60_000)
    await monitor.start()
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all'])

    await appendFile(path, '{"type":"assistant.message","data":{"content":"All permissions are now enabled."}}\n')
    await appendFile(path, '{"type":"session.permissions_changed","data":{"mode":"manual"}}\n')
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all', 'manual'])

    await appendFile(path, '{"type":"session.permissions_changed","data":{"mode":"assis')
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all', 'manual'])
    await appendFile(path, 'ted"}}\n')
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all', 'manual', 'assisted'])
    monitor.stop()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('monitor can start before Copilot creates the event file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-permission-monitor-'))
  const path = join(directory, 'events.jsonl')
  try {
    const modes: string[] = []
    const monitor = new SessionPermissionMonitor(path, (mode) => modes.push(mode), 60_000)
    await monitor.start()
    await writeFile(path, '{"type":"session.permissions_changed","data":{"mode":"allow-all"}}\n')
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all'])
    monitor.stop()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('startup finds old permission state in large histories and emits only the latest mode', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-permission-history-'))
  const path = join(directory, 'events.jsonl')
  const modes: string[] = []
  const monitor = new SessionPermissionMonitor(path, (mode) => modes.push(mode))
  try {
    await writeFile(path, '{"type":"session.permissions_changed","data":{"mode":"allow-all"}}\n'
      + '{"type":"session.permissions_changed","data":{"mode":"manual"}}\n'
      + ('{"type":"assistant.message","data":{"content":"' + 'x'.repeat(1024) + '"}}\n').repeat(8500))
    await monitor.start()
    assert.deepEqual(modes, ['manual'])
  } finally {
    await monitor.finish()
    await rm(directory, { recursive: true, force: true })
  }
})

test('finish waits for an active poll and reads events appended after its size snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-permission-drain-'))
  const path = join(directory, 'events.jsonl')
  const modes: string[] = []
  let lateWrite: Promise<void> = Promise.resolve()
  const monitor = new SessionPermissionMonitor(path, (mode) => {
    modes.push(mode)
    if (mode === 'allow-all') lateWrite = appendFile(path,
      '{"type":"session.permissions_changed","data":{"mode":"manual"}}\n')
  })
  try {
    await monitor.start()
    await writeFile(path, '{"type":"session.permissions_changed","data":{"mode":"allow-all"}}\n')
    await monitor.poll()
    await lateWrite
    await monitor.finish()
    assert.deepEqual(modes, ['allow-all', 'manual'])
    await appendFile(path, '{"type":"session.permissions_changed","data":{"mode":"assisted"}}\n')
    await monitor.poll()
    assert.deepEqual(modes, ['allow-all', 'manual'], 'finished monitor cannot emit later changes')
  } finally {
    monitor.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail is published after seeding only, on every tool change, and cleared by truncation and oversized records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-activity-detail-'))
  const path = join(directory, 'events.jsonl'), details: string[] = []
  const line = (type: string, data: object) => JSON.stringify({ type, data, timestamp: '2026-10-12T12:00:00.000Z' }) + '\n'
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, (detail) => {
    details.push(detail === null ? 'none' : detail.kind === 'thinking' ? 'thinking' : detail.tools.map((tool) => `${tool.title}${tool.detail ? ` ${tool.detail}` : ''}`).join('+'))
  })
  try {
    await writeFile(path, line('assistant.turn_start', { turnId: 'old' }) + line('tool.execution_start', { toolCallId: 'h', toolName: 'view', arguments: { path: 'h.ts' } }))
    await monitor.start()
    assert.deepEqual(details, [], 'seeding publishes nothing: a historical running tool is not current work')
    await appendFile(path, line('assistant.turn_end', { turnId: 'old' }) + line('assistant.turn_start', { turnId: '1' }))
    await monitor.poll()
    assert.deepEqual(details, ['thinking'])
    await appendFile(path, line('tool.execution_start', { toolCallId: 'a', toolName: 'powershell', arguments: { command: 'x' } })
      + line('tool.execution_start', { toolCallId: 'b', toolName: 'edit', arguments: { path: 'D:\\p\\b.ts' } })
      + line('tool.execution_complete', { toolCallId: 'a' }))
    await monitor.poll()
    assert.deepEqual(details, ['thinking', 'Running command', 'Running command+Editing b.ts', 'Editing b.ts'], 'each record publishes the change it makes')
    await appendFile(path, line('tool.execution_complete', { toolCallId: 'b' }) + line('assistant.message', { content: 'Done' }) + line('assistant.turn_end', { turnId: '1' }))
    await monitor.poll()
    assert.deepEqual(details.slice(4), ['thinking', 'none'])
    await appendFile(path, line('assistant.turn_start', { turnId: '2' }) + line('tool.execution_start', { toolCallId: 'c', toolName: 'rg', arguments: {} }))
    await monitor.poll()
    assert.equal(details.at(-1), 'Searching')
    await writeFile(path, line('assistant.turn_start', { turnId: 'fresh' }))
    await monitor.poll()
    assert.deepEqual(details.slice(-2), ['none', 'thinking'], 'a rewritten log clears the detail before the new records are read')
    await appendFile(path, line('tool.execution_start', { toolCallId: 'd', toolName: 'glob', arguments: {} }) + '{"type":"junk","data":"' + 'x'.repeat(9 * 1024 * 1024))
    await monitor.poll()
    assert.equal(details.at(-1), 'none', 'an oversized record invalidates the detail')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('the session folder is published after seeding and when a later record changes it, and cleared by a rewritten log', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-cwd-monitor-'))
  const path = join(directory, 'events.jsonl'), cwds: Array<string | null> = []
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const monitor = new SessionPermissionMonitor(path, () => {}, 60_000, () => {}, () => {}, () => {}, (cwd) => cwds.push(cwd))
  try {
    await writeFile(path, line('session.start', { context: { cwd: 'D:\\repo.worktrees\\desktop-a' } }) + line('assistant.turn_start', { turnId: '1' }))
    await monitor.start()
    assert.deepEqual(cwds, ['D:\\repo.worktrees\\desktop-a'], 'seeding publishes the folder once')
    await appendFile(path, line('assistant.turn_end', { turnId: '1' }) + line('tool.execution_start', { toolCallId: 'x', toolName: 'view' }))
    await monitor.poll()
    assert.deepEqual(cwds, ['D:\\repo.worktrees\\desktop-a'], 'unrelated records publish nothing')
    await appendFile(path, line('session.resume', { context: { cwd: 'D:\\repo.worktrees\\desktop-a' } }))
    await monitor.poll()
    assert.equal(cwds.length, 1, 'the same folder again is not republished')
    await appendFile(path, line('session.resume', { context: { cwd: 'D:\\elsewhere' } }))
    await monitor.poll()
    assert.deepEqual(cwds, ['D:\\repo.worktrees\\desktop-a', 'D:\\elsewhere'])
    await writeFile(path, line('assistant.turn_start', { turnId: '2' }))
    await monitor.poll()
    assert.equal(cwds.at(-1), null, 'a rewritten log has no folder until it says')
  } finally { monitor.stop(); await rm(directory, { recursive: true, force: true }) }
})
