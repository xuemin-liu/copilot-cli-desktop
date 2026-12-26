import test from 'node:test'
import assert from 'node:assert/strict'
import { ToolTerminals, terminalLaunch, windowsShellEnvironment } from './tool-terminal.js'
import { WslToolSelection } from './wsl-tool-settings.js'
import type { PtyLike } from './pty-backend.js'
import { spawnMyTerminal } from './myterminal-backend.js'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('SSH uses argument boundaries, native config, and validates host/options', () => {
  assert.deepEqual(terminalLaunch('ssh', { host: 'my-server', username: 'alice', port: 2222, identityFile: '/keys/my key' }, '/work', 'linux').args,
    ['-l', 'alice', '-p', '2222', '-i', '/keys/my key', '--', 'my-server'])
  for (const host of ['-oProxyCommand=bad', 'host;echo bad', 'user@host', 'host\nother']) assert.throws(() => terminalLaunch('ssh', { host }), /SSH host/)
  assert.throws(() => terminalLaunch('ssh', { host: 'ok', port: 70000 }), /port/)
  assert.throws(() => terminalLaunch('wsl', {}, '/work', 'linux'), /Windows/)
  assert.deepEqual(terminalLaunch('wsl', { distro: 'Ubuntu-24.04' }, 'D:\\work', 'win32').args, ['--distribution', 'Ubuntu-24.04', '--cd', 'D:\\work'])
})

test('Windows host shell keeps host tools without forwarding Desktop capabilities', () => {
  const clean = { Path: 'C:\\Tools', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\me' }
  assert.deepEqual(windowsShellEnvironment({ ...clean, WSLENV: 'COPILOT_DESKTOP_PR_TOOLS', COPILOT_CUSTOM_INSTRUCTIONS_DIRS: 'instructions',
    COPILOT_DESKTOP_MEETING_HELPER: 'meeting', COPILOT_DESKTOP_PR_STATE: 'pr', copilot_desktop_launch: 'launch',
    COPILOT_DESKTOP_CONTROL_STATE: 'control', COPILOT_DESKTOP_GIT_NOTES_HELPER: 'notes', COPILOT_DESKTOP_TERMINAL_STATE: 'terminal',
    COPILOT_DESKTOP_BROWSER_HELPER: 'browser' }), clean)
})

test('a WSL project launches Windows OpenSSH and explicit PowerShell without a helper bridge', { skip: process.platform !== 'win32' }, async t => {
  const launches: { file: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = []
  const manager = new ToolTerminals((file, args, { env, cwd }) => {
    launches.push({ file, args, env, cwd })
    return mockPty()
  })
  t.after(() => manager.dispose())
  const target = { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam/test' }
  const host = { COPILOT_DESKTOP_TERMINAL_STATE: 'private', WSLENV: 'SECRET', SECRET: 'host-only' }
  const status = await manager.start('p', 'ssh', 'ssh', { host: 'my-server' }, null, host, target)
  assert.equal(status.status, 'running')
  const launch = launches[0]!
  assert.match(launch.file, /OpenSSH\\ssh\.exe$/i)
  assert.deepEqual(launch.args, ['--', 'my-server'])
  assert.notEqual(launch.cwd, target.root)
  assert.ok(launch.env.SystemRoot && launch.env.USERPROFILE)
  assert.equal(launch.env.SystemRoot, process.env.SystemRoot)
  assert.equal(launch.env.USERPROFILE, process.env.USERPROFILE)
  assert.match(launch.env.PATH!, /\\System32$/i)
  for (const key of Object.keys(host)) assert.equal(launch.env[key], undefined)
  await assert.rejects(manager.start('p', 'local', 'local', {}, null, host, target), /Linux shell/)
  await manager.start('p', 'explicit', 'local', {}, '/home/user/repo', host, target, true)
  const windows = launches[1]!
  assert.equal(windows.cwd, homedir())
  assert.match(windows.file, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
  assert.deepEqual(windows.args, ['-NoLogo'])
  assert.ok(Object.keys(windows.env).some(key => /^path$/i.test(key)))
  assert.ok(!Object.keys(windows.env).some(key => /^COPILOT_DESKTOP_|^WSLENV$/i.test(key)))
  assert.deepEqual(manager.activeHostFolders(), [])
})

test('a WSL workspace terminal pins the active path until exit, close or failed startup', async t => {
  const target = { name: 'Test', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam/test' }
  for (const outcome of ['exit', 'close', 'fail']) {
    const selection = new WslToolSelection(['/home/sam/nvm/bin'])
    const pty = mockPty()
    const manager = new ToolTerminals((_file, args) => {
      assert.deepEqual(args.slice(-4), [target.root, 'tool-dir', '/home/sam/nvm/bin', 'shell'])
      assert.equal(selection.retireIfIdle(), false)
      if (outcome === 'fail') throw new Error('launch failed')
      return pty
    }, {
      wslToolSelection: location => { assert.equal(location, target); return selection },
      started() {}, output() {}, closed() {}, managed: async () => assert.fail(),
    })
    t.after(() => manager.dispose())
    const result = await manager.start('p', 't', 'wsl', {}, null, {}, target)
    if (outcome === 'fail') assert.match(result.error!, /launch failed/)
    else {
      assert.equal(result.status, 'running')
      assert.equal(selection.retireIfIdle(), false)
      if (outcome === 'close') manager.close('p', 't')
      else pty.exit()
    }
    assert.equal(selection.retireIfIdle(), true)
  }
})

test('a standalone WSL pane pins Default only for this launch and keeps unresolved shells manual', { skip: process.platform !== 'win32' }, async t => {
  const launches: { args: string[]; env: NodeJS.ProcessEnv }[] = []
  const defaults = ['Ubuntu', 'Fedora']
  const manager = new ToolTerminals((_file, args, { env }) => {
    launches.push({ args, env })
    return mockPty()
  }, undefined, {
    resolve: async name => {
      assert.equal(name, undefined)
      const distro = defaults.shift()
      if (!distro) throw new Error('Registration unavailable')
      return { name: distro, guid: '11111111-2222-3333-4444-555555555555' }
    },
    verify: async () => assert.fail('no confirmed prompt'),
  })
  t.after(() => manager.dispose())
  const config = {}, env = { WSLENV: 'X/u', X: 'helper' }, cwd = 'C:\\Project'
  for (const name of ['Ubuntu', 'Fedora', undefined]) {
    const state = await manager.start('p', 't', 'wsl', config, cwd, env)
    assert.equal(state.status, 'running')
    assert.equal(state.distro, name)
    assert.deepEqual(config, {})
    const launch = launches.at(-1)!
    assert.deepEqual(launch.args, [...(name ? ['--distribution', name] : []), '--cd', cwd])
    assert.equal(launch.env.WSLENV, name ? 'X/u:PROMPT_COMMAND/u' : 'X/u')
    assert.equal(launch.env.X, 'helper')
    assert.equal(!!launch.env.PROMPT_COMMAND, !!name)
    assert.throws(() => manager.updateTargets(() => 'pane'), /pane.*WSL Bash prompt/)
    manager.close('p', 't')
  }
  assert.notEqual(launches[0]!.env.PROMPT_COMMAND, launches[1]!.env.PROMPT_COMMAND)
  const pending = manager.start('p', 't', 'wsl', config, cwd, env)
  manager.close('p', 't')
  await assert.rejects(pending, /closed during startup/)
  assert.equal(launches.length, 3)
})

function mockPty(): PtyLike & { data(text: string): void; exit(): void; writes: string[]; kills: number; disposed: number } {
  let onData = (_data: string): void => {}, onExit = (_event: { exitCode: number }): void => {}
  return { pid: 123, writes: [], kills: 0, disposed: 0,
    onData(listener) { onData = listener }, onExit(listener) { onExit = listener }, data(text) { onData(text) }, exit() { onExit({ exitCode: 7 }) },
    write(text) { this.writes.push(text) }, resize() {}, kill() { this.kills++ }, dispose() { this.disposed++ } }
}

test('a slow terminal starts with its latest size and its replacement waits for close', async () => {
  const sizes: number[][] = []
  let built!: () => void, reaped!: () => void
  const launching = new Promise<void>(resolve => { built = resolve })
  const closed = new Promise<void>(resolve => { reaped = resolve })
  let launches = 0
  const manager = new ToolTerminals(async () => {
    launches++
    await launching
    return { ...mockPty(), closed, resize(cols, rows) { sizes.push([cols, rows]) } }
  })
  const start = () => manager.start('p', 't', 'local', {}, '.', {})
  const started = start()
  assert.deepEqual(manager.activeHostFolders(), ['.'])
  manager.resize('p', 't', 96, 34)
  manager.resize('p', 't', 120, 36)
  built()
  await started
  assert.deepEqual(sizes, [[120, 36]])
  manager.close('p', 't')
  assert.deepEqual(manager.activeHostFolders(), [])
  const next = start()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(launches, 1)
  reaped()
  await next
  assert.equal(launches, 2)
  manager.dispose()
})

test('background lifecycle distinguishes transport failure from explicit close and cancelled startup', async () => {
  const ended: boolean[] = [], pty = mockPty()
  let spawn: () => Promise<PtyLike> = async () => { throw new Error('SSH unavailable') }
  const manager = new ToolTerminals(undefined, { managed: () => spawn(), started() {}, output() {}, closed: (_profile, _id, unexpected) => ended.push(unexpected) })
  const config = { transport: 'managed' as const, connectionId: 'saved' }
  assert.equal((await manager.start('p', 't', 'ssh', config, '/work', {})).status, 'error')
  assert.deepEqual(ended, [true], 'failed SSH startup schedules retry')
  manager.close('p', 't'); assert.deepEqual(ended, [true, false])
  spawn = async () => pty
  await manager.start('p', 't', 'ssh', config, '/work', {})
  assert.equal(manager.hasActive(), true)
  assert.throws(() => manager.updateTargets(), /Close the SSH connection manually/, 'managed SSH cannot establish remote idleness')
  pty.exit(); assert.equal(ended.at(-1), true)
  assert.equal(manager.hasActive(), false)
  assert.deepEqual(manager.updateTargets().targets, [])
  manager.close('p', 't'); pty.exit(); assert.equal(ended.at(-1), false, 'late exit cannot schedule retry')
  let release!: (pty: PtyLike) => void
  spawn = () => new Promise(resolve => { release = resolve })
  const pending = manager.start('p', 't', 'ssh', config, '/work', {})
  assert.equal(manager.hasActive(), true)
  manager.close('p', 't'); const count = ended.length; release(mockPty())
  await assert.rejects(pending, /closed during startup/)
  assert.equal(ended.length, count, 'cancelled startup never schedules another retry')
})
test('terminal output cursors, project ownership, exit, and close are independent of selected UI', async () => {
  const pty = mockPty(), manager = new ToolTerminals(() => pty)
  await manager.start('p1', 't1', 'local', {}, '/work', {})
  pty.data('hello'); assert.equal(manager.read('p1', 't1', 2).output, 'llo')
  assert.throws(() => manager.write('p2', 't1', 'wrong'), /project/)
  assert.throws(() => manager.read('p1', 't1', -1), /cursor/)
  assert.throws(() => manager.read('p1', 't1', 6), /cursor/)
  manager.write('p1', 't1', 'echo hi\r'); assert.deepEqual(pty.writes, ['echo hi\r'])
  pty.data('x'.repeat(600000))
  const state = manager.read('p1', 't1'); assert.equal(state.output.length, 524288); assert.equal(state.start, state.cursor - state.output.length)
  pty.exit(); assert.equal(manager.read('p1', 't1').exitCode, 7); assert.throws(() => manager.write('p1', 't1', 'bad'), /not running/)
  manager.close('p1', 't1'); assert.throws(() => manager.read('p1', 't1'), /not connected/)
})
test('unverified processes and SSH clients cannot authorize an update with prompt-looking output', async () => {
  for (const kind of ['ssh', 'local'] as const) {
    const pty = mockPty(), manager = new ToolTerminals(() => pty)
    await manager.start('p', 't', kind, { host: 'example' }, '/work', {})
    pty.data('\x1b]133;B\x07\x1b[?2004h$ ')
    if (kind === 'local' && process.platform === 'win32') {
      assert.equal(manager.updateTargets().mode, 'powershell', 'prompt-looking output never authorizes an idle close')
    } else assert.throws(() => manager.updateTargets(), kind === 'ssh' ? /SSH connection/ : /Bash prompt/)
    assert.equal(pty.kills, 0)
    manager.dispose()
  }
})

test('PowerShell consent covers output but not new input, replacements or mixed connections', { skip: process.platform !== 'win32' }, async () => {
  const pty = mockPty()
  const manager = new ToolTerminals(() => pty, undefined, { resolve: async () => undefined, verify: async () => assert.fail('missing distro') })
  const start = () => manager.start('p', 'tab', 'local', {}, null, {})
  await start()
  const batch = manager.updateTargets()
  await batch.verify()
  pty.data('progress...')
  manager.write('p', 'tab', '\x1b[O')
  manager.write('p', 'tab', '\x1b[I')
  batch.check()
  manager.write('p', 'tab', '\x1b[Odraft')
  assert.throws(batch.check, /activity changed/)
  const replacement = manager.updateTargets()
  manager.close('p', 'tab')
  await start()
  assert.throws(replacement.check, /activity changed/, 'even when a PID is reused')
  for (const kind of ['wsl', 'ssh'] as const) {
    await manager.start('q', 'other', kind, { host: 'example' }, null, {})
    assert.throws(() => manager.updateTargets((profile, id) => profile + '/' + id),
      kind === 'wsl' ? /q\/other.*WSL Bash prompt/ : /q\/other.*SSH connection/)
    manager.close('q', 'other')
  }
  manager.dispose()
})

test('closing a tab during asynchronous spawn cannot leak the eventual process', async () => {
  let resolve!: (pty: PtyLike) => void
  const pty = mockPty(), manager = new ToolTerminals(() => new Promise<PtyLike>(done => { resolve = done }))
  const pending = manager.start('p1', 't1', 'local', {}, '/work', {})
  manager.close('p1', 't1'); resolve(pty)
  await assert.rejects(pending, /closed during startup/)
  assert.equal(pty.kills, 1); assert.equal(pty.disposed, 1)
})

test('terminal layout can reapply a grid and tolerates a concurrently closed PTY', async () => {
  const resizes: number[][] = []
  const manager = new ToolTerminals(() => {
    const pty = mockPty()
    pty.resize = (cols, rows) => { resizes.push([cols, rows]) }
    return pty
  })
  await manager.start('p', 't', 'local', {}, '/work', {})
  manager.resize('p', 't', 48, 37, true)
  manager.resize('p', 't', 48, 37, true)
  assert.deepEqual(resizes, [[48, 37], [48, 37]], 'a refit can restore a grid changed by the shell')
  manager.close('p', 't')
  manager.resize('p', 't', 48, 37, true)
  assert.throws(() => manager.resize('p', 't', 48, 37), /not connected/)
  await manager.start('p', 't', 'local', {}, '/work', {})
  manager.resize('p', 't', 48, 37)
  assert.deepEqual(resizes, [[48, 37], [48, 37], [48, 37]])
  manager.close('p', 't')
})

test('closing a terminal forces termination even if its shell ignores graceful signals', async () => {
  const pty = mockPty(), signals: (string | undefined)[] = []
  pty.kill = signal => { signals.push(signal) }
  const manager = new ToolTerminals(() => pty)
  await manager.start('p1', 't1', 'local', {}, '/work', {})
  manager.close('p1', 't1')
  assert.deepEqual(signals, ['SIGKILL'])
  assert.equal(pty.disposed, 1)
})

test('desktop PowerShell launch bypasses PATH shadowing and works without System32 in PATH', { skip: process.platform !== 'win32' }, async () => {
  const before = process.env.Path, upper = process.env.PATH
  const directory = await mkdtemp(join(tmpdir(), 'myterminal-path-'))
  try {
    await writeFile(join(directory, 'powershell.exe'), 'must never be executed')
    const trusted = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    for (const path of [directory, '']) {
      process.env.Path = path; process.env.PATH = path
      const launch = terminalLaunch('local', {}, '/project')
      let executable = ''
      await spawnMyTerminal((file, _args, options) => {
        executable = file
        assert.equal(options.cwd, '/project')
        assert.equal(options.env.COPILOT_DESKTOP_TERMINAL_HELPER, 'helper')
        return mockPty()
      }, launch.file, launch.args, { cwd: '/project', env: { COPILOT_DESKTOP_TERMINAL_HELPER: 'helper' }, cols: 80, rows: 24 })
      assert.equal(executable, trusted)
    }
  } finally {
    if (before === undefined) delete process.env.Path; else process.env.Path = before
    if (upper === undefined) delete process.env.PATH; else process.env.PATH = upper
    assert.ok(resolve(directory).startsWith(join(tmpdir(), 'myterminal-path-')))
    await rm(directory, { recursive: true, force: true })
  }
})

test('managed descriptors retain only public connection metadata across persistence', () => {
  const input = { transport: 'managed' as const, connectionId: 'saved', name: 'Named server', host: 'localhost', port: 2222, username: 'tester', password: 'must-not-persist', identityFile: 'private-key' }
  const expected = { transport: 'managed', connectionId: 'saved', name: 'Named server', host: 'localhost', port: 2222, username: 'tester' }
  assert.deepEqual(terminalLaunch('ssh', input).config, expected)
  assert.deepEqual(terminalLaunch('ssh', JSON.parse(JSON.stringify(expected))).config, expected)
})
