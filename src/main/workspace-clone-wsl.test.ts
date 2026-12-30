import assert from 'node:assert/strict'
import test from 'node:test'
import type { CloneResult } from './workspace-clone.js'
import { CloneProblem, type ClonePhase } from './workspace-clone-source.js'
import { cloneWslWorkspace, type WslCloneHost } from './workspace-clone-wsl.js'
import type { WslLocation } from './wsl-location.js'
import type { WslCloneRequest } from './wsl-protocol.js'
import type { WslCloneOutcome } from './wsl-workspaces.js'

const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
const address = 'https://github.com/owner/repo.git'
const added: WslCloneOutcome = { status: 'answered', result: { status: 'added', notice: null } }

function setup(outcome: WslCloneOutcome | ((signal: AbortSignal) => Promise<WslCloneOutcome>) = added) {
  const events: string[] = []
  const requests: { parent: string; request: WslCloneRequest }[] = []
  const prompts: [string, WslLocation][] = []
  const phases: ClonePhase[] = []
  const workspaces: WslLocation[] = []
  const controller = new AbortController()
  const state = { confirm: true, removing: false, reserved: 0, real: (path: string) => path }
  const host: WslCloneHost = {
    browse: async (_distro, path) => { events.push('browse ' + path); return { path: state.real(path) } },
    confirm: async (source, location) => { events.push('confirm'); prompts.push([source, location]); return state.confirm },
    clone: async (_distro, parent, request, signal) => {
      events.push('clone')
      requests.push({ parent, request })
      return typeof outcome === 'function' ? outcome(signal) : outcome
    },
    check() {},
    exists: location => workspaces.some(workspace => workspace.guid === location.guid && workspace.root === location.root),
    removing: () => state.removing,
    reserve() {
      events.push('reserve')
      state.reserved++
      return () => { events.push('release'); state.reserved-- }
    },
    hooksFolder: 'C:\\Users\\me\\AppData\\Roaming\\Desktop\\git-no-hooks',
    progress: phase => { phases.push(phase) },
    adding() { events.push('adding') },
    add(location) { events.push('add'); workspaces.push(location); return 'profile-1' },
    open: async () => { events.push('open') },
  }
  const run = (destination: unknown = { distro, parent: '/home/me/src' }, input: unknown = address, name: unknown = '') =>
    cloneWslWorkspace(input, name, destination, host, controller.signal)
  return { host, run, events, requests, prompts, phases, workspaces, controller, state }
}

function failed(result: CloneResult, pattern: RegExp): string {
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.match(result.message, pattern)
  return result.message
}

test('a confirmed clone runs in the real parent folder and is added as the WSL workspace that Linux reports', async () => {
  const f = setup({ status: 'answered', result: { status: 'added', notice: 'repo uses Git LFS.' } })
  f.state.real = path => path === '/home/me/src' ? '/data/src' : path
  assert.deepEqual(await f.run(), { status: 'added', notice: 'repo uses Git LFS.' })
  const location = { ...distro, root: '/data/src/repo' }
  assert.deepEqual(f.prompts, [[address, location]])
  assert.deepEqual(f.requests, [{ parent: '/data/src', request: { input: address, folder: 'repo', address, target: '/data/src/repo' } }])
  // The reservation is taken after the prompt and released at the end. Nothing waits between the last checks and the add.
  assert.deepEqual(f.events, ['browse /home/me/src', 'confirm', 'reserve', 'clone', 'browse /data/src/repo', 'adding', 'add', 'open', 'release'])
  assert.deepEqual(f.phases, ['checking', 'adding'])
  assert.deepEqual(f.workspaces, [location])
  assert.equal(f.state.reserved, 0)
})

test('the shorthand and a chosen name reach Linux as the confirmed address and folder, and / is a valid parent', async () => {
  const f = setup()
  assert.equal((await f.run({ distro, parent: '/' }, 'gh repo clone owner/repo', 'my project')).status, 'added')
  assert.deepEqual(f.requests[0], { parent: '/', request: { input: address, folder: 'my project', address, target: '/my project' } })
  assert.equal(f.prompts[0]![1].root, '/my project')
})

test('a request that names anything but a distribution and a parent folder is refused and never reaches a picker or Linux', async () => {
  for (const bad of [null, 'wsl', [], {}, { distro }, { parent: '/home/me' }, { distro: { name: 'Ubuntu' }, parent: '/home/me' },
    { distro: { ...distro, guid: 'x' }, parent: '/home/me' }, { distro, parent: 7 }]) {
    const f = setup()
    failed(await f.run(bad), /Choose a WSL distribution/)
    assert.deepEqual(f.events, [], JSON.stringify(bad))
  }
})

test('names that could mislead the confirmation or split Git search paths are refused before it is shown', async () => {
  for (const parent of ['/home/me/a:b', '/home/me/\u202egnp.exe', '/home/me/\u2066x']) {
    const f = setup()
    failed(await f.run({ distro, parent }), /cannot hold a clone/)
    assert.deepEqual(f.events, ['browse ' + parent])
  }
  // The folder that Linux resolves decides, not the text that was typed.
  const linked = setup()
  linked.state.real = () => '/srv/a:b'
  failed(await linked.run(), /cannot hold a clone/)
  assert.deepEqual(linked.events, ['browse /home/me/src'])
})

test("Desktop's own hooks folder cannot be cloned over through the Windows drive mount", async () => {
  for (const parent of ['/mnt/c/Users/me/AppData/Roaming/Desktop', '/mnt/c/users/ME/appdata/roaming/desktop']) {
    const f = setup()
    failed(await f.run({ distro, parent }, address, 'git-no-hooks'), /reserves this folder/)
    assert.deepEqual(f.events, ['browse ' + parent])
  }
  const other = setup()
  assert.equal((await other.run({ distro, parent: '/mnt/d/Users/me/AppData/Roaming/Desktop' }, address, 'git-no-hooks')).status, 'added')
  const linux = setup()
  assert.equal((await linux.run({ distro, parent: '/home/me' }, address, 'git-no-hooks')).status, 'added')
})

test('an existing workspace, a folder being removed and a full workspace list stop the clone before the prompt', async () => {
  const duplicate = setup()
  duplicate.workspaces.push({ ...distro, root: '/home/me/src/repo' })
  failed(await duplicate.run(), /already a workspace/)
  // The same folder in another distribution is another workspace, and Linux names differ by case.
  const elsewhere = setup()
  elsewhere.workspaces.push({ name: 'Rocky', guid: '99999999-2222-3333-4444-555555555555', root: '/home/me/src/repo' }, { ...distro, root: '/home/me/src/Repo' })
  assert.equal((await elsewhere.run()).status, 'added')

  const removing = setup()
  removing.state.removing = true
  failed(await removing.run(), /in use or being removed/)
  const full = setup()
  full.host.check = () => { throw new CloneProblem('No room for another workspace.') }
  failed(await full.run(), /No room/)
  for (const f of [duplicate, removing]) assert.deepEqual(f.events, ['browse /home/me/src'])
  assert.deepEqual(full.events, [])
})

test('Cancel at the prompt sends nothing to Linux and reserves nothing', async () => {
  const f = setup()
  f.state.confirm = false
  assert.deepEqual(await f.run(), { status: 'cancelled' })
  assert.deepEqual(f.events, ['browse /home/me/src', 'confirm'])
})

test('what changed while the prompt was open is checked again before anything is reserved or sent', async () => {
  const f = setup()
  f.host.confirm = async (_source, location) => { f.workspaces.push(location); return true }
  failed(await f.run(), /already a workspace/)
  const busy = setup()
  busy.host.reserve = () => { throw new Error('The WSL worktree is in use or being removed.') }
  const message = failed(await busy.run(), /in use or being removed/)
  assert.doesNotMatch(message, /partial files/)
  for (const events of [f.events, busy.events]) assert.ok(!events.includes('clone'))
})

test('a request that Linux never received is a plain cancel or the start failure, with no talk of partial files', async () => {
  const stopped = setup(async () => { stopped.controller.abort(); return { status: 'unsent', error: new Error('closed') } })
  assert.deepEqual(await stopped.run(), { status: 'cancelled' })
  const missing = setup({ status: 'unsent', error: new Error('Desktop could not find Linux Node.js in Ubuntu.') })
  assert.equal(failed(await missing.run(), /Linux Node\.js/), 'Desktop could not find Linux Node.js in Ubuntu.')
  const refused = setup({ status: 'refused', error: new Error('The Linux tools folder /opt/tools is missing.') })
  assert.equal(failed(await refused.run(), /tools folder/), 'The Linux tools folder /opt/tools is missing.')
  for (const f of [stopped, missing, refused]) {
    assert.deepEqual(f.events.slice(-2), ['clone', 'release'])
    assert.deepEqual(f.workspaces, [])
  }
})

test('when only Linux knows what is on disk, the answer names the folder to check and never says cancelled', async () => {
  const lost = setup({ status: 'unknown' })
  assert.equal(failed(await lost.run(), /partial files/),
    'Desktop lost the WSL connection during the clone. Check for partial files at /home/me/src/repo. No workspace was added.')
  const late = setup(async () => { late.controller.abort(); return { status: 'unknown' } })
  assert.equal(failed(await late.run(), /partial files/),
    'Clone cancelled. Check for partial files at /home/me/src/repo. No workspace was added.')
  for (const f of [lost, late]) {
    assert.deepEqual(f.workspaces, [])
    assert.equal(f.state.reserved, 0)
  }
})

test("Linux's own account of a cancelled or failed clone is passed on as it is", async () => {
  const cancelled = setup({ status: 'answered', result: { status: 'cancelled' } })
  assert.deepEqual(await cancelled.run(), { status: 'cancelled' })
  const partial = { status: 'failed' as const, message: 'Clone cancelled. Check for partial files at /home/me/src/repo. No workspace was added.' }
  const failure = setup({ status: 'answered', result: partial })
  assert.deepEqual(await failure.run(), partial)
  for (const f of [cancelled, failure]) assert.deepEqual(f.events.slice(-2), ['clone', 'release'])
})

test('a finished download that can no longer become a workspace says where the clone is and that none was added', async () => {
  const text = 'Clone completed at /home/me/src/repo. No workspace was added. Use Add workspace → WSL to open it if needed.'
  // A Cancel that lost the race against the last answer.
  const late = setup(async () => { late.controller.abort(); return added })
  assert.equal(failed(await late.run(), /completed/), text)
  // The new folder is not where Linux says it is.
  const moved = setup()
  moved.state.real = path => path === '/home/me/src/repo' ? '/other/repo' : path
  assert.equal(failed(await moved.run(), /completed/), text)
  // The second listing fails or is cut short by Cancel.
  const unread = setup()
  unread.host.browse = async (_distro, path) => {
    if (path.endsWith('/repo')) throw new Error('Timed out reading folders in Ubuntu. Try again.')
    return { path }
  }
  assert.equal(failed(await unread.run(), /completed/), text)
  const waiting = setup()
  waiting.host.browse = (_distro, path) => path.endsWith('/repo')
    ? new Promise(() => { queueMicrotask(() => waiting.controller.abort()) }) : Promise.resolve({ path })
  assert.equal(failed(await waiting.run(), /completed/), text)
  // The workspace list filled up, or the same folder was added, while Linux was cloning.
  const full = setup()
  let checks = 0
  full.host.check = () => { if (++checks > 3) throw new CloneProblem('No room for another workspace.') }
  assert.equal(failed(await full.run(), /completed/), text)
  const twice = setup(async () => { twice.workspaces.push({ ...distro, root: '/home/me/src/repo' }); return added })
  assert.equal(failed(await twice.run(), /completed/), text)
  for (const f of [late, moved, unread, waiting, full, twice]) {
    assert.ok(!f.events.includes('add') && !f.events.includes('adding'))
    assert.equal(f.state.reserved, 0)
  }
})

test('once the workspace is being added, a failure sends the person to the workspace list instead of denying it exists', async () => {
  const f = setup()
  f.host.open = async () => { throw new Error('WSL did not start.') }
  assert.equal(failed(await f.run(), /completed/),
    'Clone completed at /home/me/src/repo. Desktop could not finish opening the workspace. Check the workspace list. Use Add workspace → WSL to open it if needed.')
  assert.deepEqual(f.workspaces.map(workspace => workspace.root), ['/home/me/src/repo'])
  assert.deepEqual(f.events.slice(-3), ['adding', 'add', 'release'])
})

test('a first listing that is cancelled or fails ends the clone before any prompt', async () => {
  const waiting = setup()
  waiting.host.browse = () => new Promise(() => { queueMicrotask(() => waiting.controller.abort()) })
  assert.deepEqual(await waiting.run(), { status: 'cancelled' })
  const unread = setup()
  unread.host.browse = async () => { throw new Error('Enter an absolute Linux folder such as /home/user/project.') }
  assert.equal(failed(await unread.run({ distro, parent: 'relative' }), /absolute Linux folder/), 'Enter an absolute Linux folder such as /home/user/project.')
  const bad = setup()
  failed(await bad.run(undefined, 'git clone --depth 1 ' + address), /plain HTTPS or SSH/)
  for (const f of [waiting, unread, bad]) assert.ok(!f.events.includes('confirm'))
})
