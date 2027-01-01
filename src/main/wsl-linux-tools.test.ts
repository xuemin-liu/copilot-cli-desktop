import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { WslClient } from './wsl-client.js'
import { WslCliVersions } from './wsl-cli-versions.js'
import { linuxClis } from './wsl-linux-session.js'
import { inspectLinuxTools, linuxCliVersion, resolveLinuxGit, verifyLinuxToolDirectories } from './wsl-linux-tools.js'
import { wslLaunch } from './wsl-process.js'
import { encodeFrame, type WslRequest } from './wsl-protocol.js'
import { WslToolSelection } from './wsl-tool-settings.js'
import { checkWslToolReport } from './wsl-tools.js'

const linux = { skip: process.platform !== 'linux' }
const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/' }

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'wsl-tool-path-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const local = join(home, '.local/bin')
  const nvm = join(home, ".nvm/versions/node/Sam's $(false) v24/bin")
  for (const dir of [local, nvm]) await mkdir(dir, { recursive: true })
  const tool = (dir: string, name: string, body: string) =>
    writeFile(join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
  return { home, local, nvm, tool }
}

test('only Antigravity WSL sessions default OSC status reporting and respect Linux overrides', linux, async t => {
  const { home, local, tool } = await fixture(t)
  await tool(local, 'agy', 'echo "${AGY_CLI_OSC7501-unset}:${AGY_CLI_OSC7501_MESSAGES-unset}"')
  const run = (antigravityOsc: boolean, env = {}) => {
    const launch = wslLaunch(distro, join(local, 'agy'), [], { antigravityOsc })
    return execFileSync('/bin/sh', launch.args.slice(6), { env: { HOME: home, ...env }, encoding: 'utf8' }).trim()
  }
  assert.equal(run(false), 'unset:unset')
  assert.equal(run(true), 'on:brief')
  assert.equal(run(true, { AGY_CLI_OSC7501: 'off', AGY_CLI_OSC7501_MESSAGES: '' }), 'off:')
})

test('non-login worker, session and helper launches honor literal version-manager paths and reject missing entries', linux, async t => {
  const { home, local, nvm, tool } = await fixture(t)
  for (const file of ['.profile', '.bashrc', '.bash_profile']) await writeFile(join(home, file), 'echo PROFILE; exit 42\n')
  await tool(local, 'node', 'echo old')
  await symlink(process.execPath, join(nvm, 'node'))
  await tool(nvm, 'copilot', 'node --version')
  // WSL execs /bin/sh. Bash, when invoked as bash instead of sh, can source .bashrc on a socket-backed stdin.
  const sh = join(home, 'sh')
  await symlink('/bin/bash', sh)
  for (const shell of ['/bin/sh', sh]) {
    const command = (program: string, directories: string[]) =>
      wslLaunch(distro, program, ['--version'], { directories }).args.slice(6)
    const options = { env: { HOME: home, NODE_OPTIONS: '--invalid' }, timeout: 5000 }
    const run = (program: string, directories: string[]) => execFileSync(shell, command(program, directories), options)
    const output = Buffer.from(process.version + '\n')
    assert.deepEqual(run('worker', [nvm]), Buffer.concat([encodeFrame({ event: 'node-found' }), output]))
    assert.deepEqual(run('copilot', [nvm]), output)
    assert.equal(run('node', [local, nvm]).toString(), 'old\n')
    assert.equal(run('node', []).toString(), 'old\n')
    const broken = spawnSync(shell, command('worker', [nvm, join(home, 'missing')]), options)
    assert.equal(broken.status, 1)
    assert.deepEqual(broken.stdout, encodeFrame({ event: 'invalid-directory', index: 1 }))
  }
  await verifyLinuxToolDirectories([nvm])
  await rm(nvm, { recursive: true })
  await assert.rejects(verifyLinuxToolDirectories([nvm]), /missing.*reset/)
  await symlink('/', nvm)
  await assert.rejects(verifyLinuxToolDirectories([nvm]), /missing.*reset/)
})

function bundledClient(home: string, nvm: string, root: string): WslClient {
  class LinuxClient extends WslClient {
    protected override async prepareWorker() {
      const bundle = await readFile(new URL('./wsl-worker.bundle.mjs', import.meta.url))
      const { args } = this.workerLaunch(bundle.length)
      return { bundle, spawnWorker: () => spawn('/bin/sh', args.slice(6), { cwd: '/', env: { HOME: home } }) }
    }
  }
  return new LinuxClient('0123456789abcdef', { ...distro, root }, { toolSelection: new WslToolSelection([home, nvm]) })
}

test('turn checkpoints reject a broken selected Git and recheck its directory on retry', linux, async t => {
  const { home, nvm, local, tool } = await fixture(t)
  const root = join(home, 'project')
  await mkdir(root)
  await symlink(process.execPath, join(nvm, 'node'))
  await tool(nvm, 'git', 'echo selected > "$HOME/probe"\nexit 1')
  await tool(local, 'git', 'echo fallback > "$HOME/probe"\necho "git version 2.40.0"')
  const client = bundledClient(home, nvm, root)
  t.after(() => client.close())
  const owner = await client.call({ op: 'checkpoints', action: 'identity' })
  const open = () => client.call({ op: 'checkpoints', action: 'open', owner, scope: 'd'.repeat(64) })
  await assert.rejects(open(), /Install Git/)
  assert.equal(await readFile(join(home, 'probe'), 'utf8'), 'selected\n')
  await rm(nvm, { recursive: true })
  await assert.rejects(open(), (error: Error) => error.message.includes(nvm) && /missing.*reset/.test(error.message))
  assert.equal(await readFile(join(home, 'probe'), 'utf8'), 'selected\n')
})

// Simulate an nvm upgrade between the worker's Git and CLI lookups.
async function upgradeDuringGit(t: TestContext, trigger: 'worktree list' | 'HEAD^{commit}') {
  const git = await createGitFixture()
  if (!git) return t.skip('Git unavailable')
  t.after(() => git.cleanup())
  if (!git.git.supported) return t.skip('Git 2.30+ required')
  const root = git.repo('project')
  const head = git.plain(root, 'rev-parse', 'HEAD').trim()
  git.plain(root, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  const { home, nvm, local, tool } = await fixture(t)
  await symlink(process.execPath, join(nvm, 'node'))
  await symlink(git.git.path, join(local, 'git'))
  await tool(nvm, 'copilot', 'echo 1.2.3')
  await tool(local, 'copilot', 'echo called > "$HOME/fallback"\nif [ "$1" = --version ]; then echo 1.0.0; else echo "--session-id --name"; fi')
  await tool(local, 'gh', 'exit 1')
  await tool(home, 'git', [
    'dir=${0%/*}',
    'case "$*" in *"' + trigger + '"*) /bin/mv "$dir/.nvm" "$dir/removed" || exit 1 ;; esac',
    'exec "$dir/.local/bin/git" "$@"',
  ].join('\n'))
  const client = bundledClient(home, nvm, root)
  t.after(() => client.close())
  const session = { cli: 'copilot', id: null, title: null, preset: 'default', launch: DEFAULT_SESSION_LAUNCH_CONFIG, resumeMode: 'new' } as const
  return { client, home, head, nvm, session }
}

test('rule preflight never probes a fallback CLI when a tool directory disappears during Git checks', linux, async t => {
  const setup = await upgradeDuringGit(t, 'worktree list')
  if (!setup) return
  const { client, home, head, session } = setup
  const result = await client.call({ op: 'rule-preflight', head, branch: 'main', skills: { files: {}, explicitOnly: true }, session })
  await assert.rejects(readFile(join(home, 'fallback')), { code: 'ENOENT' })
  assert.deepEqual(result, { problem: 'tool-path' })
})

test('fan-out checks the selected CLI directory again after Git reads HEAD', linux, async t => {
  const setup = await upgradeDuringGit(t, 'HEAD^{commit}')
  if (!setup) return
  const { client, home, nvm, session } = setup
  await assert.rejects(client.call({ op: 'fan-out-base', session }),
    (error: Error) => error.message.includes(nvm) && /missing.*reset/.test(error.message))
  await assert.rejects(readFile(join(home, 'fallback')), { code: 'ENOENT' })
})

test('a bundled worker sees a live upgrade and cannot fall back to the old CLI when the selected directory disappears', linux, async t => {
  const { home, nvm: base, local, tool } = await fixture(t)
  // A valid path can exceed the worker's 2048-character error limit. Keep the full path and recovery steps.
  const nvm = join(base, ...Array(11).fill('x'.repeat(190)), 'bin')
  await mkdir(nvm, { recursive: true })
  await symlink(process.execPath, join(nvm, 'node'))
  await tool(nvm, 'codex', 'echo 0.2.0')
  await tool(local, 'codex', 'echo 0.1.0')
  await tool(local, 'copilot', 'echo 1.0.0')
  await tool(local, 'agy', 'echo fallback > "$HOME/agy-probe"\necho 1.6.4')
  const target = { ...distro, root: join(home, 'project') }
  await mkdir(target.root)
  await writeFile(join(target.root, 'note.txt'), 'Hello')
  const poll = { op: 'read', path: 'note.txt', known: null, poll: true } as const
  const client = bundledClient(home, nvm, target.root)
  t.after(() => client.close())
  await client.open()
  const versions = new WslCliVersions(() => {})
  versions.attach('tab', client, 'codex', '0.2.0')
  const installed = () => versions.view('tab', target, 'codex')?.version
  await versions.recheck('tab')
  assert.equal(installed(), '0.2.0')
  await tool(nvm, 'codex', 'echo 0.3.0')
  await versions.recheck('tab')
  assert.equal(installed(), '0.3.0')
  await rm(nvm, { recursive: true })
  await versions.recheck('tab')
  assert.equal(installed(), null)
  // A missing CLI directory must not break previews on the same live worker.
  assert.equal((await client.call(poll)).status, 'ok')
  const source = { cli: 'codex', id: '45e2a568-f602-49c7-952b-00ce0012cd89', launchId: null } as const
  const requests: WslRequest[] = [
    { op: 'clis' },
    { op: 'limits', cli: 'codex' },
    { op: 'connect', id: 'remote-123' },
    { op: 'side-fork', cli: 'copilot', sourceId: source.id, own: true, title: 'Side chat' },
    { op: 'antigravity-fork', sourceId: source.id, launchId: '55555555-5555-4555-8555-555555555555' },
    { op: 'packs', cli: 'codex', explicitOnly: false },
    { op: 'change-pack', cli: 'codex', explicitOnly: false, target: join(home, '.codex/skills'),
      change: { action: 'forget', id: 'example', token: 'stale' } },
    { op: 'plugins', explicitOnly: false },
    { op: 'change-plugin', explicitOnly: false, target: join(home, '.copilot'), change: { action: 'install', value: 'owner/example' } },
    { op: 'switch-read', source },
    { op: 'switch-create', source, revision: 'stale',
      destination: { cli: 'copilot', operation: '12de3729-1d02-4753-9faf-01abe18e520e', title: 'Example' } },
  ]
  for (const request of requests) {
    await assert.rejects(client.call(request), (error: Error) =>
      error.message.includes(nvm) && /Linux tool directory .*missing.*reset/.test(error.message), request.op)
  }
  await assert.rejects(readFile(join(home, 'agy-probe')), { code: 'ENOENT' })
  await mkdir(nvm, { recursive: true })
  await tool(nvm, 'codex', 'echo 0.4.0')
  await versions.recheck('tab')
  assert.equal(installed(), '0.4.0')
  await rename(target.root, join(home, 'moved'))
  assert.deepEqual(await client.call(poll), { status: 'root-missing' })
  assert.deepEqual(await client.call({ op: 'file-worktree', workspace: home }), [])
  client.close()
  assert.equal(installed(), undefined)
})

test('active Linux diagnostics match launch resolution, report missing flags and detect an in-place upgrade', linux, async t => {
  const { home, nvm, local, tool } = await fixture(t)
  const saved = process.env
  process.env = { HOME: home, PATH: nvm + ':' + local }
  t.after(() => { process.env = saved })
  const cli = (version: string) => [
    '[ "$PWD" = / ] || exit 1',
    'case "$1" in',
    '  --version) echo ' + version + ' ;;',
    '  --help) echo "--session-id --name --no-alt-screen --no-daemon" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n')
  await tool(local, 'codex', 'echo 0.1.0')
  await tool(nvm, 'codex', cli('0.2.0'))
  await tool(nvm, 'copilot', 'echo arbitrary-output >&2; exit 1')
  await tool(local, 'gh', '[ "$1" = copilot ] && [ "$2" = -- ] || exit 1\nshift 2\n' + cli('1.2.3'))
  await tool(nvm, 'git', 'echo git version 2.28.1')
  await tool(local, 'git', 'echo git version 2.40.2')
  await tool(nvm, 'windows.exe', 'echo 1.0.0')
  await symlink(join(nvm, 'windows.exe'), join(nvm, 'agy'))
  const report = checkWslToolReport(await inspectLinuxTools(true))
  const [node, git, copilot, claude, codex, agy] = report
  assert.equal(node?.path, process.execPath)
  assert.equal(node?.version, process.versions.node)
  assert.equal(git?.path, join(nvm, 'git'))
  assert.equal(git?.version, '2.28.1')
  assert.match(git!.notes.join(' '), /2\.30/)
  assert.equal(copilot?.path, join(local, 'gh'))
  assert.equal(copilot?.version, '1.2.3')
  assert.match(copilot!.notes.join(' '), /gh copilot.*Skipped.*--available-tools/)
  assert.equal(claude?.path, null)
  assert.match(claude!.notes[0]!, /Not found/)
  assert.equal(codex?.path, join(nvm, 'codex'))
  assert.equal(codex?.version, '0.2.0')
  assert.match(codex!.notes.join(' '), /--config/)
  assert.match(agy!.notes.join(' '), /native executable/)
  assert.doesNotMatch(JSON.stringify(report), /arbitrary-output/)
  assert.equal(await linuxCliVersion('copilot'), '1.2.3')
  await tool(nvm, 'codex', cli('0.3.0'))
  assert.equal(await linuxCliVersion('codex'), '0.3.0')
  assert.equal(codex?.version, '0.2.0')
  await tool(nvm, 'codex', 'echo codex 0.3.0')
  assert.equal((await linuxClis()).find(c => c.cli === 'codex')?.version, '0.3.0')
  await tool(nvm, 'codex', 'echo arbitrary-output')
  assert.equal((await linuxClis()).find(c => c.cli === 'codex')?.version, 'unknown')
  assert.equal(await linuxCliVersion('codex'), null)
  assert.doesNotMatch(JSON.stringify(await inspectLinuxTools(true)), /arbitrary-output/)
  await tool(nvm, 'git', 'echo arbitrary-output; exit 1')
  assert.equal(await resolveLinuxGit(true), null)
  const failed = (await inspectLinuxTools(true))[1]!
  assert.equal(failed.path, join(nvm, 'git'))
  assert.match(failed.notes.join(' '), /Could not verify/)
  const system = await resolveLinuxGit(false)
  if (system) {
    assert.match(system.path, /^\/usr\/(local\/)?bin\/git$/)
    const fallback = (await inspectLinuxTools(false))[1]!
    assert.equal(fallback.path, system.path)
    assert.match(fallback.notes.join(' '), /skipped.*\/git/)
  }
})
