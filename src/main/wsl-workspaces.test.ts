import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { wslDiscardHint } from '../renderer/components/WslPicker.js'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'
import type { WorkspaceProfile } from './types.js'
import { WslClient } from './wsl-client.js'
import type { WslLocation } from './wsl-location.js'
import { encodeFrame, FrameReader, type WslRequest } from './wsl-protocol.js'
import { WslWorkspaces } from './wsl-workspaces.js'

const distro = { name: 'Rocky10', guid: '11111111-2222-3333-4444-555555555555' }
const other = { name: 'Ubuntu', guid: '66666666-2222-3333-4444-555555555555' }
const project = { ...distro, root: '/home/user/project' }
const profileId = '0123456789abcdef'
const bundle = Buffer.from('workspace helper')
const startup = Buffer.concat([
  encodeFrame({ event: 'node-found' }), encodeFrame({ event: 'node', version: '24.21.0' }), encodeFrame({ event: 'ready' }),
])
const flush = () => new Promise(resolve => setImmediate(resolve))

/** Workspaces whose workers are in-memory streams that answer each request with `answer`. */
function workspaces(answer: (request: WslRequest) => unknown) {
  const workers: Array<{ exit(): void; requests: WslRequest[] }> = []
  const clients: WslClient[] = []
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null as number | null, kill() { child.exitCode = 1 },
    })
    const requests: WslRequest[] = []
    let skip = bundle.length
    const reader = new FrameReader(({ id, request }) => {
      requests.push(request as WslRequest)
      child.stdout.write(encodeFrame({ id, result: answer(request as WslRequest) }))
    })
    child.stdin.on('data', (chunk: Buffer) => {
      const header = Math.min(skip, chunk.length)
      skip -= header
      if (chunk.length > header) reader.push(chunk.subarray(header))
    })
    queueMicrotask(() => child.stdout.write(startup))
    workers.push({
      requests,
      exit() { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0) },
    })
    return child as unknown as ChildProcessWithoutNullStreams
  }
  const wsl = new WslWorkspaces({
    discard: { idle: () => false, confirm: async () => false },
    userData: () => tmpdir(),
    profile: id => id === profileId ? { id, wsl: project } as unknown as WorkspaceProfile : undefined,
    notify() {},
    createClient: (id, target: WslLocation, options) => {
      const client = new (class extends WslClient {
        protected override async prepareWorker() { return { bundle, spawnWorker: spawn } }
      })(id, target, options)
      clients.push(client)
      return client
    },
  })
  return { wsl, workers, clients }
}

const listing = (fields: Record<string, unknown> = {}) => ({ path: '/home/user', folders: ['project'], truncated: false, ...fields })

test('after the connection drops, Git requests ask the panel to reopen and never start a worker', async () => {
  const { wsl, workers } = workspaces(request => request.op === 'git' && request.channel === 'open' ? { repos: [] } : null)
  await wsl.git(profileId, 7, 'open', [profileId])
  assert.equal(workers.length, 1)
  workers[0]!.exit()
  await flush()
  for (const channel of ['rescan', 'stage']) {
    await assert.rejects(wsl.git(profileId, 7, channel, [profileId, 'repo-1', ['file']])!,
      (error: Error) => error.message === GIT_SUBSCRIPTION_MISSING)
  }
  // The new client exists but never spawned a worker or wrote a frame.
  assert.equal(workers.length, 1)
  wsl.dispose()
})

test('the folder picker reuses one connection per distribution until it drops, misbehaves or is disposed', async () => {
  let reply: unknown = listing()
  const { wsl, workers, clients } = workspaces(() => reply)
  await wsl.browse(distro, null)
  await wsl.browse(distro, '/home/user')
  assert.equal(workers.length, 1)
  await wsl.browse(other, null)
  assert.equal(workers.length, 2)
  workers[0]!.exit()
  await flush()
  await wsl.browse(distro, null)
  assert.equal(workers.length, 3)
  reply = listing({ path: 'relative' })
  await assert.rejects(wsl.browse(distro, null), /Invalid Linux folder/)
  assert.equal(clients[2]!.closed, true)
  reply = listing()
  await wsl.browse(distro, null)
  assert.equal(workers.length, 4)
  wsl.dispose()
  assert.deepEqual(clients.map(client => client.closed), [true, true, true, true])
  await assert.rejects(wsl.browse(distro, null), /Choose a WSL distribution/)
})

test('the picker passes on a valid home folder only', async () => {
  let reply: unknown
  const { wsl } = workspaces(() => reply)
  for (const [fields, expected] of [
    [{}, {}],
    [{ home: 'relative', homeLinked: false }, {}],
    [{ home: '/home/user', homeLinked: 'yes' }, {}],
    [{ home: '/home/user', homeLinked: false }, { home: '/home/user', homeLinked: false }],
    [{ home: '/home/user', homeLinked: true }, { home: '/home/user', homeLinked: true }],
  ] as const) {
    reply = listing(fields)
    const result = await wsl.browse(distro, null)
    assert.deepEqual({ home: result.home, homeLinked: result.homeLinked },
      { home: undefined, homeLinked: undefined, ...expected })
  }
  wsl.dispose()
})

test('the picker explains where discard cannot work', () => {
  const home = { path: '/home/user', linked: false }
  for (const path of ['/home/user', '/home/user/', '/home', '/']) assert.match(wslDiscardHint(path, home) ?? '', /home folder or a folder that contains it/)
  for (const path of ['/home/user/project', '/home/username', '/srv/app']) assert.equal(wslDiscardHint(path, home), null)
  for (const path of ['/mnt/c', '/mnt/c/src/app', '/mnt/D/work']) assert.match(wslDiscardHint(path, home) ?? '', /Windows drive/)
  assert.equal(wslDiscardHint('/mnt/wsl/shared', home), null)
  assert.match(wslDiscardHint('/home/user/project', { ...home, linked: true }) ?? '', /unavailable in this distribution/)
  // Without a home folder from a listing, only the Windows drive hint applies.
  assert.equal(wslDiscardHint('/home/user', null), null)
  assert.match(wslDiscardHint('/mnt/c/x', null) ?? '', /Windows drive/)
  assert.equal(wslDiscardHint('relative', home), null)
})
