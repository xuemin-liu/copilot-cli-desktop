import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { WorkspaceLocation } from './wsl-location.js'
import { workspaceRevealPath, type WorkspaceRevealDeps } from './workspace-reveal.js'

const guid = '11111111-2222-3333-4444-555555555555'
const folder = { isDirectory: () => true, isSymbolicLink: () => false }
const never = () => new Promise<never>(() => undefined)

function deps(location: WorkspaceLocation, changes: Partial<Record<keyof WorkspaceRevealDeps, unknown>> = {}): WorkspaceRevealDeps {
  return { platform: 'win32', checkDistribution: async () => undefined, current: () => location, ...changes } as WorkspaceRevealDeps
}

test('a local workspace is revealed where it is, also through a junction', async () => {
  const base = await mkdtemp(join(tmpdir(), 'workspace-reveal-'))
  try {
    const real = join(base, 'real'), link = join(base, 'link'), file = join(base, 'file.txt')
    await mkdir(real)
    await symlink(real, link, 'junction')
    await writeFile(file, 'x')
    for (const path of [real, link]) assert.equal(await workspaceRevealPath({ path }, deps({ path })), path)
    for (const path of [file, join(base, 'gone')]) await assert.rejects(workspaceRevealPath({ path }, deps({ path })), /missing or its drive/)
    await assert.rejects(workspaceRevealPath({ path: real }, deps({ path: real }, { current: () => null })), /changed or was removed/)
    await assert.rejects(workspaceRevealPath({ path: real }, deps({ path: real }, { current: () => ({ path: link }) })), /changed or was removed/)
    await assert.rejects(workspaceRevealPath({ path: real }, deps({ path: real }, { stat: never, localLimitMs: 10 })), /missing or its drive/, 'an offline drive does not hang')
  } finally { await rm(base, { recursive: true, force: true }) }
})

test('a WSL workspace is revealed on the share of the distribution that was saved', async () => {
  const location: WorkspaceLocation = { path: null, wsl: { name: 'Ubuntu', guid, root: '/home/sam/my project' } }
  const calls: string[] = []
  const lstat = async (path: string) => { calls.push(path); return folder }
  const checkDistribution = async () => { calls.push('check') }
  assert.equal(await workspaceRevealPath(location, deps(location, { lstat, checkDistribution })), '\\\\wsl.localhost\\Ubuntu\\home\\sam\\my project')
  assert.deepEqual(calls, ['check', '\\\\wsl.localhost\\Ubuntu\\home\\sam\\my project', 'check'], 'the registration is checked before and after')
  await workspaceRevealPath(location, deps(location, { lstat: async () => ({ isDirectory: () => false, isSymbolicLink: () => true }) }))

  let checks = 0
  await assert.rejects(workspaceRevealPath(location, deps(location, { lstat, checkDistribution: async () => { if (++checks === 2) throw new Error('replaced') } })), /replaced/)
  const live = structuredClone(location)
  await assert.rejects(workspaceRevealPath(live, deps(live, { lstat: async () => { live.wsl!.root = '/home/sam/other'; return folder } })), /changed or was removed/)
  await assert.rejects(workspaceRevealPath(location, deps(location, { lstat: async () => { throw new Error('EIO') } })), /missing in Ubuntu/)
  await assert.rejects(workspaceRevealPath(location, deps(location, { lstat: never, wslLimitMs: 10 })), /missing in Ubuntu/)
  await assert.rejects(workspaceRevealPath(location, deps(location, { platform: 'linux', lstat })), /Only Windows/)
  for (const root of ['/', '/home/sam/a:b', 'home/sam', '/home/../sam']) {
    const odd: WorkspaceLocation = { path: null, wsl: { name: 'Ubuntu', guid, root } }
    await assert.rejects(workspaceRevealPath(odd, deps(odd, { lstat })), /cannot show this Linux folder/)
  }
})
