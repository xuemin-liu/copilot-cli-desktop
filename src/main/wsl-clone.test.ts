import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGitFixture, findGitForTests } from './fixtures/git-fixture.js'
import { localClone } from './fixtures/workspace-clone.js'
import { emptyResult } from './git-process.js'
import type { GitRunOptions, GitRunResult, GitRunner } from './git-runner.js'
import type { CloneResult } from './workspace-clone.js'
import { HOST_CLONE_WORDING } from './workspace-clone-git.js'
import { cloneInLinux, WSL_CLONE_WORDING } from './wsl-clone.js'
import { validCloneResult } from './wsl-protocol.js'

const address = 'https://github.com/owner/repo.git'
const skip = await findGitForTests() ? false : 'Git is not installed'
type Git = () => Promise<Pick<GitRunner, 'run'> | null>

// The adaptor only joins and compares paths, so the same code is exercised in a host folder here and in Linux there.
function setup(t: TestContext) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'wsl-clone-')))
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10 }))
  const target = join(parent, 'repo')
  const phases: string[] = []
  const controller = new AbortController()
  const request = { input: address, folder: 'repo', address, target }
  const run = (git: Git, changed: Partial<typeof request> = {}, ownError?: (error: unknown) => boolean) =>
    cloneInLinux(parent, { ...request, ...changed }, git, (phase, percent) => { if (percent === undefined) phases.push(phase) }, controller.signal, ownError)
  return { parent, target, phases, controller, run }
}

function failed(result: CloneResult, message: string | RegExp): string {
  assert.equal(result.status, 'failed', JSON.stringify(result))
  if (typeof message === 'string') assert.equal(result.message, message)
  else assert.match(result.message, message)
  assert.doesNotMatch(result.message, /Project folder|local Git|local SSH|local folder|private-token/)
  return result.message
}

function mockGit(transport: (options: GitRunOptions) => Promise<GitRunResult>): Git {
  return async () => ({ run: async options => {
    if (options.args[0] === 'config') return emptyResult({ exitCode: 1 })
    if (options.args.includes('--get-url')) return emptyResult({ exitCode: 0, stdout: Buffer.from(options.args.at(-1)! + '\n') })
    return transport(options)
  } })
}

test('the Linux adaptor clones and checks out with the shared clone, reports no host step and names WSL in its refusals', { skip }, async t => {
  const f = (await createGitFixture())!
  t.after(() => f.cleanup())
  const repo = f.repo('source')
  const bare = join(f.root, 'bare.git')
  f.plain(f.root, 'clone', '--bare', repo, bare)
  const { run, target, phases } = setup(t)
  const calls: GitRunOptions[] = []
  const git: Git = async () => ({ run: options => {
    calls.push(options)
    return f.runner.run(localClone(options, address, bare))
  } })
  const result = await run(git)
  assert.deepEqual(result, { status: 'added', notice: null })
  // 'adding' is the host's step: it still has to check the folder, and its Cancel must stay available until then.
  assert.deepEqual(phases, ['checking', 'cloning', 'verifying', 'checkout', 'verifying'])
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8').trim(), 'one')
  assert.equal(f.plain(target, 'config', '--local', '--get', 'remote.origin.url').trim(), address)
  assert.equal(f.plain(target, 'rev-parse', 'HEAD'), f.plain(repo, 'rev-parse', 'HEAD'))
  assert.ok(calls.filter(call => call.kind).every(call => call.disableHooks))
  assert.equal(calls.filter(call => call.kind === 'network').length, 1)

  const count = calls.length
  failed(await run(git), WSL_CLONE_WORDING.exists)
  assert.match(WSL_CLONE_WORDING.exists, /Add workspace → WSL/)
  assert.equal(calls.length, count, 'an existing destination is refused before Git runs')
})

test('a destination or address other than the confirmed one fails as a change, never as a cancel, and creates nothing', async t => {
  const { run, target, parent, phases } = setup(t)
  let asked = 0
  const git: Git = async () => { asked++; return null }
  failed(await run(git, { target: join(parent, 'other') }), WSL_CLONE_WORDING.changed)
  failed(await run(git, { address: 'https://github.com/owner/other.git' }), WSL_CLONE_WORDING.changed)
  // The typed text decides what is cloned. A request whose confirmed address names another repository is refused.
  failed(await run(git, { input: 'https://github.com/owner/other.git' }), WSL_CLONE_WORDING.changed)
  assert.equal(asked, 0)
  assert.deepEqual(phases, [])
  assert.equal(existsSync(target), false)
  assert.equal(existsSync(join(parent, 'other')), false)
})

test('Git that is missing or too old is answered for the distribution, and a caller-owned lookup error is passed on untouched', async t => {
  const { run, target } = setup(t)
  failed(await run(async () => null), WSL_CLONE_WORDING.noGit)
  const tools = new Error('The Linux tools folder is missing.')
  await assert.rejects(run(async () => { throw tools }, {}, error => error === tools), error => error === tools)
  // Any other failure of the lookup stays inside the clone's own fixed text.
  failed(await run(async () => { throw new Error('private-token') }), /Could not complete the clone/)
  failed(await run(async () => { throw tools }, {}, () => false), /Could not complete the clone/)
  assert.equal(existsSync(target), false)
})

test('sign-in and host key failures point at the distribution, and only an empty reservation is removed', async t => {
  const { run, target } = setup(t)
  for (const [stderr, message] of [['Authentication failed', WSL_CLONE_WORDING.signIn], ['Host key verification failed', WSL_CLONE_WORDING.hostKey]] as const) {
    failed(await run(mockGit(async () => emptyResult({ exitCode: 128, stderr: stderr + ' private-token' }))), message)
    assert.equal(existsSync(target), false)
  }
  assert.match(WSL_CLONE_WORDING.signIn, /this distribution/)
})

test('a clone stopped during the download keeps its partial folder and says where it is', async t => {
  const { run, target, controller } = setup(t)
  const message = failed(await run(mockGit(async options => {
    writeFileSync(join(target, 'keep'), 'partial')
    controller.abort()
    assert.equal(options.signal?.aborted, true)
    return emptyResult({ cancelled: true, stderr: 'private-token' })
  })), /cancelled/)
  assert.ok(message.includes(target))
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'partial')
})

test('a clone stopped before Git wrote anything is reported as cancelled and leaves no folder', async t => {
  const { run, target, controller } = setup(t)
  const result = await run(mockGit(async () => {
    controller.abort()
    return emptyResult({ cancelled: true })
  }))
  assert.deepEqual(result, { status: 'cancelled' })
  assert.equal(existsSync(target), false)
})

test('the host texts stay as they were, apart from the pointer to cloning into WSL', () => {
  assert.deepEqual(HOST_CLONE_WORDING, {
    exists: 'That destination already exists. Choose a new folder name or use Project folder to open an existing repository.',
    changed: 'The destination changed. Choose a local folder again.',
    local: 'Choose a local parent folder on this computer. To clone into WSL, choose WSL under Clone into. Network shares are not supported.',
    noGit: 'Could not find a supported local Git. Check your Git installation.',
    open: 'Use Project folder to open it if needed.',
    hostKey: 'SSH could not verify the host. Check the host key with your local SSH client.',
    signIn: 'Git could not sign in. Check repository access and your local Git credentials or SSH key, then try again.',
    conditional: 'Git cannot confirm this address with your conditional Git settings. Clone it separately and open the project folder.',
  })
  assert.deepEqual(Object.keys(WSL_CLONE_WORDING).sort(), Object.keys(HOST_CLONE_WORDING).sort())
  for (const text of Object.values(WSL_CLONE_WORDING)) assert.doesNotMatch(text, /Project folder|local Git|local SSH|local folder|this computer/)
})

test('only a complete clone result is accepted from Linux', () => {
  for (const good of [{ status: 'cancelled' }, { status: 'added', notice: null }, { status: 'added', notice: 'LFS' }, { status: 'failed', message: 'x' }]) {
    assert.equal(validCloneResult(good), true, JSON.stringify(good))
  }
  for (const bad of [undefined, null, 'added', {}, { status: 'added' }, { status: 'added', notice: 1 }, { status: 'failed' }, { status: 'failed', message: null }, { status: 'done' }]) {
    assert.equal(validCloneResult(bad), false, JSON.stringify(bad))
  }
})
