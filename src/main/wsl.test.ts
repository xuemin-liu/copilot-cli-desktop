import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { activateWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, normalizeDesktopConfig, readDesktopConfigSnapshot,
  workspaceConfigProblem, workspaceProfileId, writeDesktopConfig } from './desktop-config.js'
import { usesHostCliQuota } from './cli-quota-types.js'
import { isCatalogTab } from './desktop-session-catalog.js'
import { fileTabKey } from './file-view.js'
import { GitTrustStore, heldIncludesHash } from './git-trust.js'
import { portableDesktop } from './migration-inventory.js'
import { parseSessionCommand } from './wsl-session-command.js'
import { sessionBrowserAllowed, sessionTerminalAllowed, wslBrowserAllowed, wslSessionToolsAllowed, wslTerminalAllowed } from './session-tools-policy.js'
import { bundledSkillsPickerShown } from './bundled-skills.js'
import { permitsWslApproval, WslClient } from './wsl-client.js'
import { isWslShare, localFolder, readWslLocation, trimLinuxPath, validLinuxRoot, workspaceLabel, wslKey, type WslLocation } from './wsl-location.js'
import { disconnectedWorkspace, registeredDistributions, wslEnvironment, wslLaunch } from './wsl-process.js'
import { encodeFrame, FrameReader, MAX_FRAME_BYTES, wslGitCommands, wslGitWrites, type WslRequest, type WslResponse, type WslSession } from './wsl-protocol.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { prepareWslSession, wslSessionDiscovery, type WslDiscoverySource } from './wsl-session.js'
import { GIT_SUBSCRIPTION_MISSING } from './git-types.js'

/** A discovery source that always answers with one fixed client. */
const fixedSource = (client: WslClient): WslDiscoverySource => ({ current: () => client, existing: () => client, taken: () => [], claims: new Set() })

const distro = { name: 'Example-10.1', guid: '11111111-2222-3333-4444-555555555555' }
const guest = { ...distro, root: "/home/Someone/Project & 'two' $HOME 世界" }
const replacement = { ...guest, guid: 'aaaaaaaa-2222-3333-4444-555555555555' }
const otherCase = { ...guest, root: guest.root.toLowerCase() }
const profileId = workspaceProfileId(guest)

test('a running list is diagnostic only, including when the distro stops immediately after the probe', async () => {
  const check = async () => {}
  for (const encoding of ['utf8', 'utf16le'] as const) {
    const list = async () => Buffer.from('\uFEFFUbuntu\r\n' + distro.name + '\r\n', encoding)
    await assert.rejects(disconnectedWorkspace(distro, check, list), /WSL disconnected/)
    await assert.rejects(disconnectedWorkspace(otherCase, check, async () => Buffer.from('Ubuntu\r\n', encoding)), /asleep/)
  }
  await assert.rejects(disconnectedWorkspace(distro, check, async () => Buffer.alloc(0)), /asleep/)
  await assert.rejects(disconnectedWorkspace(distro, check, async () => { throw new Error('failed') }), /WSL disconnected/)
  await assert.rejects(disconnectedWorkspace(distro, check, async () => Buffer.from('Invalid output')), /WSL disconnected/)
  await assert.rejects(disconnectedWorkspace(replacement, async () => { throw new Error('missing or replaced') },
    async () => assert.fail('identity first')), /missing or replaced/)
})

test('portable WSL workspaces are distinct by registration and case and separate from local projects', async t => {
  // The migration reader checks every parent directory. macOS normally aliases /var to /private/var.
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'desktop-wsl-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'desktop.json')
  const config = structuredClone(DEFAULT_DESKTOP_CONFIG)
  const local = activateWorkspaceProfile(config, dir)
  const profile = activateWorkspaceProfile(config, guest)
  assert.equal(profile.path, null)
  assert.equal(profile.id, profileId)
  assert.equal(workspaceLabel(profile), 'WSL · Example-10.1 · ' + guest.root)
  assert.throws(() => localFolder(profile), /local workspace/)
  assert.equal(activateWorkspaceProfile(config, { ...guest }).id, profileId)
  for (const location of [replacement, otherCase]) {
    const another = activateWorkspaceProfile(config, location)
    assert.notEqual(another.id, profileId)
    assert.notEqual(fileTabKey(wslKey(location), 'a'), fileTabKey(wslKey(guest), 'a'))
  }
  assert.notEqual(fileTabKey(wslKey(guest), 'Foo'), fileTabKey(wslKey(guest), 'foo'))
  assert.equal(config.profiles.length, 4)
  await writeDesktopConfig(file, config)
  const saved = await readDesktopConfigSnapshot(file)
  assert.equal(saved.readOnlyReason, undefined)
  assert.deepEqual(saved.config.profiles.find(p => p.id === profileId)?.wsl, guest)
  assert.equal(saved.config.profiles.find(p => p.id === local.id)?.path, dir)
  const portable = JSON.parse((await portableDesktop(file)).toString())
  assert.deepEqual(portable.profiles.map((p: { path: string }) => p.path), [dir])
  assert.deepEqual(portable.wslProfiles.map((p: { wsl: WslLocation }) => p.wsl), config.profiles.flatMap(p => p.wsl ? [p.wsl] : []))
  // Releases with local-only normalization skip non-string paths. Their profile count guard must stop any write.
  const legacy = { ...config, profiles: config.profiles.filter(p => typeof p.path === 'string') }
  assert.ok(workspaceConfigProblem(config, legacy))
  for (const change of [{ wsl: null }, { wsl: { ...guest, root: '../other' } }, { path: dir }, { general: true }]) {
    const malformed: unknown = { ...config, profiles: [{ ...profile, ...change }] }
    await writeFile(file, JSON.stringify(malformed))
    assert.ok((await readDesktopConfigSnapshot(file)).readOnlyReason)
    assert.deepEqual(normalizeDesktopConfig(malformed).profiles, [])
  }
})

test('a Linux location is canonical, never a drive, a switch, a network path or a relative folder', () => {
  for (const share of ['\\\\wsl$\\Example\\home', '//WSL.localhost/Example', '\\\\?\\UNC\\wsl$\\Example']) assert.ok(isWslShare(share))
  for (const other of ['C:\\Projects', '//wsl.example/Example', '/wsl$/foo']) assert.ok(!isWslShare(other))
  for (const root of ['/', guest.root, '/-dir', '/a/💻']) {
    assert.deepEqual(readWslLocation({ ...distro, root, extra: true }), { ...distro, root })
  }
  for (const root of [null, '', '/a/../b', '/./b', '//host', '/dir/', '/a\\b', 'C:/', '/x\narg', '/a\0', '/\ud800', '/' + 'a'.repeat(4096)]) {
    assert.equal(readWslLocation({ ...distro, root }), null)
  }
  for (const name of ['-d', 'a/b', 'name\r', 'a;b', '', '../', '--exec']) {
    assert.throws(() => wslLaunch({ ...guest, name }, 'node'))
  }
  assert.equal(readWslLocation({ ...guest, guid: 'example' }), null)
})

test('a typed Linux folder may end in slashes, and nothing else about it is changed', () => {
  for (const [typed, folder] of [['/home/sam/app/', '/home/sam/app'], ['/home/sam/app///', '/home/sam/app'], ['/home/sam/app', '/home/sam/app'],
    ['/', '/'], ['///', '/'], ['', ''], ['home/', 'home/'], ['~/app/', '~/app/'], ['//server/share/', '//server/share']] as const) {
    assert.equal(trimLinuxPath(typed), folder, typed)
  }
  assert.equal(validLinuxRoot('/home/sam/app/'), false, 'a stored folder still has one spelling')
})

test('registration discovery accepts BOM, CRLF, UTF-16LE and UTF-8 and rejects ambiguous or unlisted names', () => {
  const record = (d: WslLocation) => 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{' + d.guid.toUpperCase()
    + '}\r\n    DistributionName    REG_SZ    ' + d.name + '\r\n'
  const list = '\uFEFF' + distro.name + '\r\nAnother\r\n--version\r\n'
  for (const encoding of ['utf16le', 'utf8'] as const) {
    const names = Buffer.from(list, encoding)
    assert.deepEqual(registeredDistributions(names, record(guest)), [distro])
    assert.deepEqual(registeredDistributions(names, record(guest) + record(replacement)), [])
    assert.deepEqual(registeredDistributions(names, record({ ...guest, name: 'Unavailable' })), [])
  }
})

test('wsl.exe gets a fixed script, an explicit distro and separate arguments, without Windows session secrets', () => {
  const args = ['--name=a "b" $(whoami)', "a\nb", '$x']
  const launch = wslLaunch(guest, '/usr/local/bin/copilot', args)
  assert.match(launch.file, /\\System32\\wsl\.exe$/i)
  assert.match(launch.cwd, /\\System32$/i)
  assert.deepEqual(launch.args.slice(0, 7), ['--distribution', distro.name, '--cd', '/', '--exec', '/bin/sh', '-c'])
  assert.equal(launch.args[7], wslLaunch(otherCase, 'shell').args[7])
  assert.deepEqual(launch.args.slice(8), ['desktop', guest.root, '/usr/local/bin/copilot', ...args])
  const dir = '/tmp/copilot-meeting-Aa1234'
  const withHelper = wslLaunch(guest, '/usr/bin/copilot', args, { meetingDir: dir })
  assert.equal(withHelper.args[7], launch.args[7])
  assert.deepEqual(withHelper.args.slice(8), ['desktop', guest.root, 'meeting', dir, '/usr/bin/copilot', ...args])
  assert.deepEqual(withHelper.env, launch.env)
  const tools = '/home/test user/.copilot/.copilot-desktop-workflows/' + 'f'.repeat(64)
  const workflows = wslLaunch(guest, '/usr/bin/copilot', args, { meetingDir: dir, tools })
  assert.equal(workflows.args[7], launch.args[7])
  assert.deepEqual(workflows.args.slice(8), ['desktop', guest.root, 'workflows', tools, 'meeting', dir, '/usr/bin/copilot', ...args])
  assert.deepEqual(workflows.env, launch.env)
  const sessionDir = '/tmp/copilot-tools-Aa1234'
  const both = wslLaunch(guest, '/usr/bin/copilot', args, { meetingDir: dir, tools, sessionDir })
  assert.deepEqual(both.args.slice(8), ['desktop', guest.root, 'workflows', tools, 'meeting', dir, 'session-tools', sessionDir, '/usr/bin/copilot', ...args])
  assert.deepEqual(both.env, launch.env)
  const configured = wslLaunch(guest, '/usr/bin/copilot', args, {
    meetingDir: dir, tools, sessionDir, directories: ["/opt/Sam's bins", '/opt/$(date)'], launchId: 'id',
  })
  assert.equal(configured.args[7], both.args[7])
  assert.deepEqual(configured.args.slice(8), ['desktop', guest.root, 'tool-dir', "/opt/Sam's bins", 'tool-dir', '/opt/$(date)',
    'launch-id', 'id', ...both.args.slice(10)])
  for (const bad of [dir, tools, sessionDir + '/..', '/mnt/c' + sessionDir, sessionDir + '\n']) {
    assert.throws(() => wslLaunch(guest, '/usr/bin/copilot', args, { meetingDir: dir, tools, sessionDir: bad }), /session tools directory/)
  }
  for (const invalid of [tools + '/..', '/mnt/c' + tools, '/work/..' + tools, 'C:' + tools, tools.slice(0, -1)]) {
    assert.throws(() => wslLaunch(guest, '/usr/bin/copilot', args, { tools: invalid }), /workflow directory/)
  }
  for (const invalid of [dir + '/../tmp', dir + ',other', dir + '\n', '/tmp/elsewhere', '/mnt/c/Users']) {
    assert.throws(() => wslLaunch(guest, '/usr/bin/copilot', args, { meetingDir: invalid }), /meeting directory/)
  }
  const env = wslEnvironment({ SystemRoot: 'C:\\Windows', PATH: 'C:\\unsafe', WSLENV: 'TOKEN', TOKEN: 'secret',
    GITHUB_TOKEN: 'secret', COPILOT_HOME: 'Windows', COPILOT_DESKTOP_PR_TOOLS: 'secret', NODE_OPTIONS: 'bad' })
  assert.deepEqual(env, { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' })
})

test('the WSL shell uses /bin/sh when SHELL is unset', { skip: process.platform !== 'linux' }, () => {
  const launch = wslLaunch({ ...guest, root: '/' }, 'shell')
  // Bash can fill in SHELL from /etc/passwd at startup, even with an empty environment.
  const output = execFileSync('/bin/sh', ['-c', 'unset SHELL\n' + launch.args[7], ...launch.args.slice(8)], {
    env: { HOME: '/' }, input: 'printf "%s" "$0"; exit 0\n', encoding: 'utf8', timeout: 5000,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  assert.equal(output, '/bin/sh')
})

test('framed WSL messages handle split headers, multiple packets, binary sizes and invalid input', () => {
  const messages = [{ data: 'a\0🌎', n: 1 }, { nested: [true, false, null] }]
  const wire = Buffer.concat(messages.map(encodeFrame))
  for (const size of [1, 3, 4, 13, wire.length]) {
    const output: unknown[] = []
    const reader = new FrameReader(value => output.push(value))
    for (let i = 0; i < wire.length; i += size) reader.push(wire.subarray(i, i + size))
    assert.deepEqual(output, messages)
  }
  for (const length of [0, 1, MAX_FRAME_BYTES + 1, 0xffffffff]) {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(length)
    assert.throws(() => new FrameReader(() => assert.fail('unexpected frame')).push(header), /length/)
  }
  for (const message of [[], null, 'invalid']) assert.throws(() => new FrameReader(() => assert.fail('unexpected frame')).push(encodeFrame(message)))
})

test('WSL trust is per distro and Linux folder. Writes need the specific outstanding approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-wsl-trust-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = (d: WslLocation) => new GitTrustStore(join(dir, 'trust.json'), root => wslKey({ ...d, root }))
  const hash = 'a'.repeat(64)
  await store(guest).trust(guest.root, hash)
  await store(guest).approveHooks(guest.root, hash)
  await store(guest).approveIncludes(guest.root, hash)
  for (const d of [guest, otherCase, replacement]) {
    const read = store(d)
    assert.equal(await read.isTrusted(d.root, hash), d === guest)
    assert.equal(await read.areHooksApproved(d.root, hash), d === guest)
    assert.equal(await read.areIncludesApproved(d.root, hash), d === guest)
  }
  const request = (channel: string, ...args: unknown[]): Extract<WslRequest, { op: 'git' }> => ({ op: 'git', sender: 1, channel, args: [profileId, 'repo-1', ...args] })
  assert.equal(permitsWslApproval(request('trust', hash), 'trust', hash), true)
  assert.equal(permitsWslApproval(request('trust', hash), 'approveIncludes', hash), false)
  assert.equal(permitsWslApproval(request('trust', heldIncludesHash(hash)), 'approveIncludes', hash), true)
  assert.equal(permitsWslApproval(request('trust', heldIncludesHash(hash)), 'trust', hash), true)
  assert.equal(permitsWslApproval(request('trust', hash), 'trust', 'b'.repeat(64)), false)
  assert.equal(permitsWslApproval(request('status', hash), 'trust', hash), false)
  assert.equal(permitsWslApproval(request('commit', 'message', 1, null), 'approveHooks', hash), false)
  assert.equal(permitsWslApproval(request('commit', 'message', 1, hash), 'approveHooks', hash), true)
  assert.equal(permitsWslApproval(request('commit-selected', ['file'], 'message', 1, hash), 'approveHooks', hash), true)
  assert.equal(permitsWslApproval(request('amend', 'message', 1, hash), 'approveHooks', hash), true)
  for (const action of ['sync', 'branch', 'amend']) {
    assert.equal(permitsWslApproval(request(action, hash, 1, null), 'approveHooks', hash), false)
    assert.equal(permitsWslApproval(request(action, hash, 1, hash), 'trust', hash), false)
  }
})

test('unsupported actions cannot start a helper. Closed or unsubscribed clients never silently reconnect', async () => {
  const client = new WslClient(profileId, guest)
  // Only listing goes through the subscribed Git panel. Cleanup needs a separate host authorization.
  assert.equal(wslGitWrites.has('worktrees'), false)
  for (const action of ['sync', 'branch', 'amend', 'worktrees', 'turns', 'turn-files', 'turn-diff', 'notes-diff', 'worktree-storage']) {
    assert.ok(wslGitCommands.has(action))
    await assert.rejects(client.git(1, action, [profileId]), (error: Error) => error.message === GIT_SUBSCRIPTION_MISSING)
  }
  // The storage report only reads. Ending one that nobody waits for is dropped, like a close. Nothing moves a cache.
  for (const action of ['worktree-storage', 'worktree-storage-cancel']) {
    assert.ok(wslGitCommands.has(action))
    assert.equal(wslGitWrites.has(action), false)
  }
  assert.equal(await client.git(1, 'worktree-storage-cancel', [profileId]), undefined)
  for (const action of ['worktree-remove', 'worktree-cleanup', 'worktree-storage-recover']) {
    assert.equal(wslGitCommands.has(action), false)
    await assert.rejects(client.git(1, action, [profileId]), /unavailable in WSL/)
  }
  // The marker lets the Git panel reopen its subscription instead of showing a dead end.
  await assert.rejects(client.git(1, 'stage', [profileId]), (error: Error) => error.message === GIT_SUBSCRIPTION_MISSING)
  client.close()
  await assert.rejects(client.call({ op: 'clis' }), /disconnected/)
  const tab = { wslDistro: distro.name, remote: false, lastSessionId: 'native-id' }
  assert.equal(usesHostCliQuota({ remote: false }), true)
  assert.equal(usesHostCliQuota(tab), false)
  assert.equal(isCatalogTab(tab, new Set(['native-id'])), true)
  assert.equal(bundledSkillsPickerShown(tab), true)
  assert.equal(sessionBrowserAllowed(tab), false)
  assert.equal(sessionTerminalAllowed(tab), false)
})

test('Linux session tools require a shell-enabled WSL Copilot session, separate from Windows helpers', () => {
  const wsl = { wslDistro: 'Rocky10', sessionPermissionPreset: 'default' } as const
  for (const sessionPermissionPreset of ['default', 'trusted-directory', 'full-auto', 'full-access'] as const) {
    assert.equal(wslSessionToolsAllowed({ ...wsl, sessionPermissionPreset }), true)
  }
  for (const extra of [{ cli: 'codex' }, { cli: 'claude' }, { cli: 'antigravity' }, { wslDistro: '' }, { remote: true },
    { sideChat: true }, { reviewer: true }, { tempReviewer: true }, { sessionPermissionPreset: 'read-only' }]) {
    assert.equal(wslSessionToolsAllowed(Object.assign({}, wsl, extra)), false)
  }
  assert.equal(wslSessionToolsAllowed({ wslDistro: 'Rocky10' }), false)
  assert.equal(wslSessionToolsAllowed(undefined), false)
})

test('WSL browser and terminal eligibility follows each CLI, and never reaches restricted, remote or reviewer sessions', () => {
  const wsl = { wslDistro: 'Ubuntu' }
  for (const cli of ['codex', 'claude', 'antigravity'] as const) {
    assert.deepEqual([wslBrowserAllowed({ ...wsl, cli }), wslTerminalAllowed({ ...wsl, cli })], [true, false])
    const all = { ...wsl, cli, otherCliConfig: { approval: 'allow-all' } }
    assert.deepEqual([wslBrowserAllowed(all), wslTerminalAllowed(all), wslSessionToolsAllowed(all)], [true, true, false])
    for (const extra of [{ wslDistro: '' }, { remote: true }, { sideChat: true }, { reviewer: true }, { tempReviewer: true }, { cli: 'unknown' },
      { sessionPermissionPreset: 'default' }, { otherCliConfig: { approval: 'invented' } }, { otherCliConfig: [] }, { otherCliConfig: { approval: 'plan' } }]) {
      assert.equal(wslBrowserAllowed(Object.assign({}, all, extra)), false, cli + JSON.stringify(extra))
      assert.equal(wslTerminalAllowed(Object.assign({}, all, extra)), false, cli + JSON.stringify(extra))
    }
  }
  assert.equal(wslTerminalAllowed({ ...wsl, cli: 'codex', otherCliConfig: { approval: 'allow-all', sandbox: 'read-only' } }), false)
  assert.equal(wslTerminalAllowed({ ...wsl, sessionPermissionPreset: 'default' }), true)
  assert.equal(wslTerminalAllowed({ ...wsl, sessionPermissionPreset: 'read-only' }), false)
})

test('WSL command boundary rejects file routes, extra authority and malformed input', () => {
  const browser = { kind: 'browser', command: 'snapshot', args: [] }
  const terminal = (request: unknown) => ({ kind: 'terminal', request })
  const write = { action: 'write', id: 'pane', text: 'pwd\r' }
  for (const tool of [browser, terminal(write), terminal({ action: 'list' }), terminal({ action: 'read', id: 'pane', cursor: 0, generation: 'g1' }),
    { ...browser, command: 'recordings' }, { ...browser, command: 'recording', args: ['r123456'] },
    terminal({ action: 'interrupt', id: 'pane' })]) assert.deepEqual(parseSessionCommand({ tool }), tool)
  for (const tool of [null, { ...browser, save: 'C:/file' }, { ...browser, command: 'test', plan: {}, output: 'C:/result.json' },
    { ...browser, command: 'recording' }, { ...browser, command: 'constructor' }, { ...browser, command: 'request', args: ['../secret'] },
    terminal({ ...write, ownerId: 'other' }), terminal({ ...write, text: 'x'.repeat(64001) }),
    terminal({ action: 'read', id: 'pane', cursor: -1 }), terminal({ ...write, generation: 'g1' }), ...['broadcast', 'split', 'create', 'close', 'restart', 'resize'].map(action => terminal({ action }))]) {
    assert.throws(() => parseSessionCommand({ tool }))
  }
})

test('WSL desktop commands only construct bounded window commands and never forward caller paths or authority', () => {
  const desktop = (command: string, args: unknown[] = [], extra = {}) => ({ kind: 'desktop', command, args, ...extra })
  const frame = 'f123456789abc', ticket = 'a'.repeat(24)
  const parse = (tool: object) => parseSessionCommand({ tool })
  const valid: Array<[string, string[], object]> = [
    ['status', [], {}], ['windows', [], {}], ['cancel', [], {}], ['acquire', [], {}],
    ['acquire', [ticket], { ticket }], ['release', [ticket], { ticket }],
    ['screenshot', [], {}], ['screenshot', ['123'], { target: '123' }], ['focus', ['123'], { windowId: '123' }],
    ['key', [frame, 'ctrl+s'], { frameId: frame, chord: 'ctrl+s' }],
    ['move', [frame, '1', '2'], { frameId: frame, x: 1, y: 2 }],
    ['scroll', [frame, '1', '2', '-3'], { frameId: frame, x: 1, y: 2, dy: -3, dx: 0 }],
    ['drag', [frame, '1', '2', '3', '4'], { frameId: frame, x: 1, y: 2, toX: 3, toY: 4 }],
    ['click', [frame, '1', '2', 'right', 'double'], { frameId: frame, x: 1, y: 2, button: 'right', double: true }],
  ]
  for (const [command, args, body] of valid) assert.deepEqual(parse(desktop(command, args)), { kind: 'desktop', command, body })
  assert.deepEqual(parse(desktop('type', [frame], { text: '한글' })), { kind: 'desktop', command: 'type', body: { frameId: frame, text: '한글' } })
  for (const tool of [
    desktop('screenshot', ['screen']), desktop('screenshot', ['screen:0']), desktop('screenshot', ['1'], { outputPath: 'C:\\a.png' }),
    desktop('screenshot', ['1', '-OutputPath', '/tmp/a.png']), desktop('focus', ['-3']), desktop('windows', [], { tabId: 'tab-1' }),
    desktop('windows', [], { body: {} }), desktop('status', [], { token: 'key' }), desktop('acquire', ['bad']),
    desktop('click', [frame, '1', 'NaN']), desktop('click', [frame, '1', 2]), desktop('click', [frame, '1', '2', 'other']),
    desktop('key', [frame, 'enter'], { text: 'x' }), desktop('type', [frame], { text: '한'.repeat(1366) }),
    desktop('type', [frame, '-File', 'C:\\file']), desktop('type', [frame]), desktop('enable'), desktop('constructor'),
  ]) assert.throws(() => parse(tool))
})

test('refuse worktree flags, Windows executables and invalid conversation IDs before PTY launch', async () => {
  const request: WslSession = { cli: 'copilot', title: null, preset: 'default',
    launch: DEFAULT_SESSION_LAUNCH_CONFIG, resumeMode: 'auto-resume', id: '45e2a568-f602-49c7-952b-00ce0012cd89' }
  for (const invalid of [
    { args: ['--worktree=branch'] }, { args: ['--worktree'] }, { args: ['a\0b'] },
    { program: 'C:\\Temp\\copilot.exe' }, { program: 'relative' }, { sessionId: '../elsewhere' },
    { sessionId: '0f6167e4-2cab-4ec9-9d77-b69446966365' },
  ]) {
    class FakeClient extends WslClient {
      override async call<T extends WslRequest>(_request: T): Promise<WslResponse<T>> {
        return { program: '/usr/bin/copilot', args: [], sessionId: request.id, version: '1', warning: null, ...invalid } as WslResponse<T>
      }
    }
    const client = new FakeClient(profileId, guest)
    await assert.rejects(prepareWslSession(client, request, fixedSource(client)), /Invalid WSL launch response/)
  }
})

test('an immediate restart can still discover the Linux conversation, then releases the snapshot exactly once', async () => {
  const actions: string[] = []
  const saved = '45e2a568-f602-49c7-952b-00ce0012cd89'
  class FakeClient extends WslClient {
    override async discovery<T extends Extract<WslRequest, { op: 'discovery' }>>(request: T): Promise<WslResponse<T>> {
      actions.push(request.action)
      if (request.action === 'start') return { snapshot: [] } as WslResponse<T>
      if (request.action !== 'check') return null as WslResponse<T>
      await new Promise(resolve => setImmediate(resolve))
      actions.push('found')
      return saved as WslResponse<T>
    }
  }
  const scan = wslSessionDiscovery(fixedSource(new FakeClient(profileId, guest)), 'codex')
  await scan.ready()
  scan.cancel()
  assert.equal(await scan.check?.(), saved)
  scan.cancel()
  assert.equal(await scan.check?.(), saved)
  assert.deepEqual(actions, ['start', 'check', 'found', 'cancel'])
})
