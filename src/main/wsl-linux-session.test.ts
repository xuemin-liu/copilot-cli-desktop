import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { antigravityDataRoot, claudeConfigRoot, codexSessionsRoot } from './agent-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { linuxClis, LinuxDiscoveries, linuxSession, linuxSessionSummary, linuxSessionTitle, nativeProgram } from './wsl-linux-session.js'
import type { WslSession } from './wsl-protocol.js'

test('Linux session titles require a live launch even for a valid saved ID', async () => {
  await assert.rejects(linuxSessionTitle('/tmp', { cli: 'copilot', id: randomUUID(), launchId: null }), /Invalid Linux title request/)
})

test('Linux automatic names verify the live launch and project and keep the wand permissive', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-title-'))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = home
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(home, { recursive: true, force: true })
  })
  const cwd = join(home, 'repo')
  const project = join(home, 'projects', 'fixture')
  const sessions = join(home, 'sessions')
  for (const path of [cwd, project, sessions]) await mkdir(path, { recursive: true })
  const source = { cli: 'claude', id: randomUUID(), launchId: randomUUID() } as const
  const child = spawn('sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', source.launchId,
    process.execPath, 'process.stdout.write("ready"); process.stdin.resume()'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, 'exit')
    child.kill()
    await done
  })
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('Launch fixture exited early') })])
  const session = join(sessions, child.pid + '.json')
  await writeFile(session, JSON.stringify({ pid: child.pid, sessionId: source.id, cwd }))
  const history = join(project, source.id + '.jsonl')
  const prompt = (content: string) => JSON.stringify({ type: 'user', sessionId: source.id, message: { role: 'user', content } }) + '\n'
  await writeFile(history, prompt('hello there'))
  assert.equal(await linuxSessionTitle(cwd, source, cwd), null)
  assert.equal(await linuxSessionTitle(cwd, source), 'there')
  await writeFile(history, prompt('hello there') + prompt('Fix login redirects'))
  assert.equal(await linuxSessionTitle(cwd, source, cwd), 'Fix login redirects')
  const skill = JSON.stringify({ type: 'user', sessionId: source.id, origin: { kind: 'human' }, message: { role: 'user',
    content: '<command-message>deliver-pr</command-message>\n<command-name>/deliver-pr</command-name>\n<command-args>Fix login redirects</command-args>' } }) + '\n'
  await writeFile(history, skill)
  assert.equal(await linuxSessionTitle(cwd, source, cwd), 'Fix login redirects')
  await writeFile(history, skill + JSON.stringify({ type: 'ai-title', aiTitle: 'Login page redirects in a loop', sessionId: source.id }) + '\n')
  assert.equal(await linuxSessionTitle(cwd, source, cwd), 'Login page redirects in a loop')
  assert.equal(await linuxSessionTitle(cwd, source), 'Fix login redirects', 'the wand still reads the requests')
  await assert.rejects(linuxSessionTitle(cwd, source, home))
  await writeFile(session, JSON.stringify({ pid: child.pid, sessionId: randomUUID(), cwd }))
  await assert.rejects(linuxSessionTitle(cwd, source, cwd))
})

test('Linux close summaries require a live launch even for a valid saved ID', async () => {
  await assert.rejects(linuxSessionSummary('/tmp', { cli: 'claude', id: randomUUID(), launchId: null }, '/tmp'), /Invalid Linux summary request/)
  await assert.rejects(linuxSessionSummary('/tmp', { cli: 'claude', id: 'not-an-id', launchId: randomUUID() }, '/tmp'), /Invalid Linux summary request/)
})

test('Linux close summaries are read offline for the launch that owns the conversation', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-summary-'))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = home
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(home, { recursive: true, force: true })
  })
  const cwd = join(home, 'repo')
  const project = join(home, 'projects', 'fixture')
  const sessions = join(home, 'sessions')
  for (const path of [cwd, project, sessions]) await mkdir(path, { recursive: true })
  const source = { cli: 'claude', id: randomUUID(), launchId: randomUUID() } as const
  const child = spawn('sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3"', 'sh', source.launchId,
    process.execPath, 'process.stdout.write("ready"); process.stdin.resume()'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, 'exit')
    child.kill()
    await done
  })
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw new Error('Launch fixture exited early') })])
  const session = join(sessions, child.pid + '.json')
  await writeFile(session, JSON.stringify({ pid: child.pid, sessionId: source.id, cwd }))
  const history = join(project, source.id + '.jsonl')
  const record = (type: 'user' | 'assistant', content: string, extra: object = {}) =>
    JSON.stringify({ type, sessionId: source.id, message: { role: type, content, ...(type === 'assistant' ? { model: 'claude-model' } : {}) }, ...extra }) + '\n'
  await writeFile(history, record('user', '<command-name>/model</command-name>'))
  assert.equal(await linuxSessionSummary(cwd, source, cwd), null, 'a conversation with no request has no summary')
  await writeFile(history, record('user', '<command-name>/model</command-name>') + record('user', 'Repair the login redirect.')
    + record('assistant', 'The redirect keeps its query now.') + record('assistant', 'API Error: 529', { isApiErrorMessage: true }))
  const summary = 'Repair the login redirect. · Latest reply — The redirect keeps its query now.'
  assert.equal(await linuxSessionSummary(cwd, source, cwd), summary)
  // A linked worktree is checked against its project. This folder is not a worktree of anything.
  await assert.rejects(linuxSessionSummary(cwd, source, home), /worktree changed/)
  await assert.rejects(linuxSessionSummary(cwd, { ...source, launchId: randomUUID() }, cwd), 'another launch')
  await assert.rejects(linuxSessionSummary(cwd, { ...source, id: randomUUID() }, cwd), 'a conversation this launch does not own')
  await writeFile(session, JSON.stringify({ pid: child.pid, sessionId: randomUUID(), cwd }))
  await assert.rejects(linuxSessionSummary(cwd, source, cwd), 'the launch moved to another conversation')
})

// Runs in the Linux CI job as well as in a local distro. Only --version and --help reach these fixtures.
test('Linux CLI launch and resume use native settings and verified guest stores', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-native-cli-'))
  const original = process.env
  const bin = join(home, '.local', 'bin')
  // os.homedir() can still consult the real user when process.env is replaced. Specify every CLI store.
  process.env = { HOME: home, PATH: bin, COPILOT_HOME: join(home, '.copilot'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'), ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') }
  t.after(async () => { process.env = original; await rm(home, { recursive: true, force: true }) })
  for (const folder of [copilotSessionRoot(process.env), claudeConfigRoot(), codexSessionsRoot(), antigravityDataRoot()]) {
    assert.ok(folder.startsWith(home + '/'), 'Session stores must be in the disposable fixture')
  }
  const cwd = join(home, 'Project with spaces')
  const write = async (path: string, text: string) => {
    assert.ok(path.startsWith(home + '/'))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, { mode: 0o700 })
  }
  await mkdir(cwd)
  for (const name of ['copilot', 'claude', 'codex', 'agy']) await write(join(bin, name), [
    '#!/bin/sh', 'case "$1" in', '  --version) echo 1.2.3 ;;',
    '  --help) echo "--session-id --name --model --effort --no-alt-screen --no-server --no-daemon --available-tools"; echo "-C <directory>" ;;',
    '  *) exit 1 ;;', 'esac', '',
  ].join('\n'))
  await write(join(bin, 'windows.exe'), '#!/bin/sh\nexit 1\n')
  await symlink(join(bin, 'windows.exe'), join(bin, 'shim'))
  assert.equal(await nativeProgram('shim', process.env), null)
  await write(join(bin, 'claude.exe'), '\x7fELF fixture')
  await symlink(join(bin, 'claude.exe'), join(bin, 'npm-claude'))
  assert.equal(await nativeProgram('npm-claude', process.env), join(bin, 'npm-claude'), 'a Linux program can be called .exe')
  const choices = await linuxClis()
  assert.equal(choices.length, 4)
  assert.ok(choices.every(choice => choice.version === '1.2.3'))
  const request: WslSession = { cli: 'copilot', title: 'Linux $project', preset: 'default',
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG, model: 'test-model' }, resumeMode: 'new', id: null }
  const copilot = await linuxSession(cwd, request)
  const id = copilot.sessionId!
  assert.equal(copilot.program, join(bin, 'copilot'))
  assert.ok(copilot.args.includes('--name=Linux $project'))
  assert.ok(copilot.args.includes('--session-id=' + id))
  assert.ok(copilot.args.includes('test-model'))
  for (const cli of ['copilot', 'claude'] as const) {
    await assert.rejects(linuxSession(cwd, { ...request, id, cli, requireStored: true }), /verify/)
  }
  const empty = await linuxSession(cwd, { ...request, id, title: 'Project "two"' })
  assert.ok(empty.args.includes('--session-id=' + id))
  assert.ok(!empty.args.some(arg => arg.startsWith('--name=')))
  await assert.rejects(linuxSession(cwd, { ...request, resumeMode: 'picker' }), /picker/)
  await assert.rejects(linuxSession(cwd, { ...request, launch: { ...request.launch, worktree: true } }), /Worktrees/)
  await write(join(copilotSessionRoot(process.env), id, 'events.jsonl'),
    JSON.stringify({ type: 'session.start', data: { startTime: '2026-01-01T00:00:00Z', context: { cwd } } }) + '\n')
  await assert.rejects(linuxSession(cwd, { ...request, id, requireStored: true }), /verify/)
  const resumed = await linuxSession(cwd, { ...request, id })
  assert.ok(resumed.args.includes('--resume=' + id) && resumed.args.includes(cwd))
  assert.ok(!resumed.args.includes('test-model'))
  const imported = await linuxSession(cwd, { ...request, id, imported: true })
  assert.ok(imported.args.includes('--resume=' + id) && imported.args.includes('test-model'))
  await assert.rejects(linuxSession(cwd.toLowerCase(), { ...request, id }), /no longer belongs/)

  // /cwd rewrites the folder in workspace.yaml. The tab still restarts, back in its own folder.
  const state = join(copilotSessionRoot(process.env), id)
  const began = (folder: string) => write(join(state, 'events.jsonl'),
    JSON.stringify({ type: 'session.start', data: { startTime: '2026-01-01T00:00:00Z', sessionId: id, context: { cwd: folder } } }) + '\n')
  await began(cwd)
  for (const folder of [cwd + '/packages', '/elsewhere', '/' + 'x'.repeat(2000)]) {
    await write(join(state, 'workspace.yaml'), 'cwd: ' + folder + '\n')
    const back = await linuxSession(cwd, { ...request, id, requireStored: true })
    assert.ok(back.args.includes('--resume=' + id))
    assert.equal(back.args[back.args.indexOf('-C') + 1], cwd)
  }
  // A conversation that began elsewhere is another workspace's, even one that worked in this folder's subfolder last.
  await began('/elsewhere')
  await write(join(state, 'workspace.yaml'), 'cwd: ' + cwd + '/packages\n')
  await assert.rejects(linuxSession(cwd, { ...request, id }), /no longer belongs/)
  // Without -C Copilot would resume in the other folder. One that never moved needs no -C.
  await began(cwd)
  const program = await readFile(join(bin, 'copilot'), 'utf8')
  await write(join(bin, 'copilot'), program.replace('; echo "-C <directory>"', ''))
  await assert.rejects(linuxSession(cwd, { ...request, id }), /version supporting -C/)
  await write(join(state, 'workspace.yaml'), 'cwd: ' + cwd + '\n')
  assert.ok((await linuxSession(cwd, { ...request, id })).args.includes('--resume=' + id))
  await write(join(bin, 'copilot'), program)

  const project = join(home, 'trusted-project')
  const worktree = join(home, 'trusted-project.worktrees', 'review-123456')
  const git = (...args:string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd:project, env:{ HOME:home, PATH:original.PATH, GIT_CONFIG_NOSYSTEM:'1' },
  })
  await mkdir(project)
  git('init','-q','-b','main')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','initial')
  git('worktree','add','-q','--detach',worktree,'HEAD')
  const review: WslSession = { ...request, cli:'claude', automatic:'review', reviewRoot:project }
  await assert.rejects(linuxSession(worktree, review), /trust/)
  await write(join(claudeConfigRoot(),'.claude.json'), JSON.stringify({projects:{[project]:{hasTrustDialogAccepted:true}}}))
  assert.ok((await linuxSession(worktree, review)).sessionId)
  await assert.rejects(linuxSession(cwd, review), /worktree/)
  await assert.rejects(linuxSession(worktree, {...review, automatic:'schedule'}), /trust/)
  assert.ok((await linuxSession(project, {...review, automatic:'schedule'})).sessionId)
  const linkedProject = join(home,'linked-project')
  git('worktree','add','-q','--detach',linkedProject,'HEAD')
  const linkedReview = { ...review, reviewRoot:linkedProject }
  await assert.rejects(linuxSession(worktree, linkedReview), /trust/)
  await write(join(claudeConfigRoot(),'.claude.json'), JSON.stringify({projects:{[linkedProject]:{hasTrustDialogAccepted:true}}}))
  assert.ok((await linuxSession(worktree, linkedReview)).sessionId)
  await assert.rejects(linuxSession(cwd, linkedReview), /worktree/)

  const claude = await linuxSession(cwd, { ...request, cli: 'claude', config: { model: 'test-model' } })
  assert.deepEqual(claude.args, ['--model', 'test-model', '--session-id', claude.sessionId])
  await write(join(claudeConfigRoot(), 'projects', 'folder', claude.sessionId + '.jsonl'), JSON.stringify({ cwd }) + '\n')
  assert.deepEqual((await linuxSession(cwd, { ...request, cli: 'claude', id: claude.sessionId })).args, ['--resume', claude.sessionId])
  await assert.rejects(linuxSession(cwd, { ...request, cli: 'claude', config: { approval: 'plan' } }), /settings/)
  // A stored conversation keeps what it last used, with or without saved settings.
  await write(join(claudeConfigRoot(), 'projects', 'folder', claude.sessionId + '.jsonl'),
    JSON.stringify({ type: 'assistant', sessionId: claude.sessionId, cwd, effort: 'high', message: { model: 'claude-sonnet-5-5' } }) + '\n')
  for (const config of [undefined, { model: 'test-model', reasoningEffort: 'low' }]) {
    const saved = await linuxSession(cwd, { ...request, cli: 'claude', id: claude.sessionId, ...(config ? { config } : {}) })
    assert.deepEqual(saved.args, ['--effort', 'high', '--resume', claude.sessionId])
  }
  await assert.rejects(linuxSession(cwd, { ...request, cli: 'claude', id: claude.sessionId, config: { approval: 'plan' } }), /settings/)
  await write(join(bin, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo 1.2.4 ;;\n  --help) echo "--session-id --model" ;;\nesac\n')
  assert.deepEqual((await linuxSession(cwd, { ...request, cli: 'claude', id: claude.sessionId })).args, ['--resume', claude.sessionId])
  // Nor does the model it last used stop it, when this CLI cannot be confirmed to take one.
  await write(join(bin, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo 1.2.5 ;;\n  --help) echo "--session-id --effort" ;;\nesac\n')
  const variable = process.env.ANTHROPIC_MODEL
  process.env.ANTHROPIC_MODEL = 'haiku'
  try {
    assert.deepEqual((await linuxSession(cwd, { ...request, cli: 'claude', id: claude.sessionId })).args, ['--effort', 'high', '--resume', claude.sessionId])
  } finally { if (variable === undefined) delete process.env.ANTHROPIC_MODEL; else process.env.ANTHROPIC_MODEL = variable }

  const strictClaude = { ...request, cli: 'claude', id: claude.sessionId, requireStored: true } as const
  assert.ok((await linuxSession(cwd, strictClaude)).args.includes('--resume'))
  await write(join(claudeConfigRoot(), 'projects', 'duplicate', claude.sessionId + '.jsonl'),
    JSON.stringify({ cwd, sessionId: claude.sessionId }) + '\n')
  await assert.rejects(linuxSession(cwd, strictClaude), /verify/)

  const scans = new LinuxDiscoveries()
  for (const cli of ['codex', 'antigravity'] as const) {
    const scan = { op: 'discovery', cli, key: randomUUID() } as const
    const id = randomUUID()
    assert.equal((await linuxSession(cwd, { ...request, cli })).sessionId, null)
    await scans.run(cwd, { ...scan, action: 'start' })
    assert.equal(await scans.run(cwd, { ...scan, action: 'check' }), null)
    if (cli === 'codex') {
      const day = new Date()
      const dir = join(codexSessionsRoot(), String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
      await write(join(dir, 'rollout-now-' + id + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n')
    } else {
      const root = antigravityDataRoot()
      await write(join(root, 'conversations', id + '.pb'), 'payload')
      const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
      try {
        db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)')
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(id, JSON.stringify([pathToFileURL(cwd).href]))
      } finally { db.close() }
    }
    assert.equal(await scans.run(cwd, { ...scan, action: 'check' }), id)
    await scans.run(cwd, { ...scan, action: 'cancel' })
    await assert.rejects(scans.run(cwd, { ...scan, action: 'check' }), /disconnected/)
    const saved = await linuxSession(cwd, { ...request, cli, id, requireStored: true, ...(cli === 'codex' ? { config: { model: 'test-model' } } : {}) })
    assert.deepEqual(saved.args, cli === 'codex' ? ['--no-daemon', '--no-alt-screen', 'resume', id] : ['--no-server', '--conversation', id])
    await assert.rejects(linuxSession(cwd.toLowerCase(), { ...request, cli, id }), /could not verify/i)
    if (cli === 'codex') {
      const dir = join(codexSessionsRoot(), '1999', '01', '01')
      const wrong = randomUUID()
      for (const key of [wrong, id]) {
        await write(join(dir, 'rollout-copy-' + key + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n')
        await assert.rejects(linuxSession(cwd, { ...request, cli, id: key, requireStored: true }), /verify/)
      }
    }
  }
})

test('Linux Antigravity discovery claims a conversation for the launch that holds its presence lock', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'wsl-presence-owner-'))
  const original = process.env
  process.env = { ...original, ANTIGRAVITY_GEMINI_DIR: join(home, '.gemini') }
  const children: ReturnType<typeof spawn>[] = []
  t.after(async () => {
    process.env = original
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const done = once(child, 'exit')
      child.kill()
      await done
    }))
    await rm(home, { recursive: true, force: true })
  })
  const root = antigravityDataRoot()
  assert.ok(root.startsWith(home + '/'), 'The Antigravity store must be in the disposable fixture')
  const cwd = join(home, 'project')
  await mkdir(cwd)
  await mkdir(join(root, 'conversations'), { recursive: true })
  await mkdir(join(root, 'presence'), { recursive: true })
  const scans = new LinuxDiscoveries()
  const launchId = randomUUID()
  const scan = { op: 'discovery', cli: 'antigravity', key: randomUUID(), launchId } as const
  await scans.run(cwd, { ...scan, action: 'start' })
  const id = randomUUID()
  await writeFile(join(root, 'conversations', id + '.pb'), 'payload')
  const lock = join(root, 'presence', id + '.lock')
  await writeFile(lock, '')
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'))
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(id, JSON.stringify([pathToFileURL(cwd).href]))
  } finally { db.close() }
  // No process of this launch holds the conversation yet, so it is not claimed.
  assert.equal(await scans.run(cwd, { ...scan, action: 'check' }), null)
  // The launch marker must be in the process's own initial environment, as wsl-process.ts sets it.
  const script = 'require("node:fs").openSync(process.argv[1], "r+"); process.stdout.write("ready"); process.stdin.on("end", () => process.exit()); process.stdin.resume(); setInterval(() => {}, 1000)'
  const holder = spawn('sh', ['-c', 'export COPILOT_DESKTOP_LAUNCH="$1:$$"; exec "$2" -e "$3" "$4"', 'sh', launchId, process.execPath, script, lock],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  children.push(holder)
  await Promise.race([
    once(holder.stdout!, 'data'),
    once(holder, 'exit').then(() => { throw new Error('Presence fixture exited before holding the lock') }),
  ])
  assert.equal(await scans.run(cwd, { ...scan, action: 'check' }), id)
})
