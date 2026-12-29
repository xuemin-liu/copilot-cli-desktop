// Helpers that the main lifecycle tests of more than one area share. A helper only one area uses is in that area's file.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  access,
  mkdir,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import {
  join,
  resolve,
} from 'node:path'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import { emptyCliQuotaSnapshot } from './cli-quota-types.js'
import {
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import { realPathNative } from './real-path.js'
import type { AgentSwitchPreview } from './session-agent-switch.js'
import {
  bundledGuideHash,
  readWslSkillBundle,
} from './wsl-skills.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'

/** Migration is Windows to Windows only; on other platforms the app does not offer it. */
export const migrationOnly = { skip: process.platform === 'win32' ? false : 'migration is Windows only' }
export const SOURCE = '11111111-1111-4111-8111-111111111111'

export function trackStartup(window: ReturnType<Harness['windowFor']>) {
  const calls: string[] = []
  Object.assign(window, {
    isMinimized: () => true,
    restore: () => calls.push('restore'),
    show: () => { calls.push('show'); window.emit('show') },
    focus: () => calls.push('focus'),
  })
  return calls
}

export async function exitAndWaitForCompletionNotice(h: Harness, spawnIndex: number, label: string): Promise<void> {
  const notices = h.captureWorkflowNotifications()
  const before = notices.length
  h.spawns[spawnIndex]!.emitExit()
  // The PTY reads the last session records before it emits session-completed.
  await waitFor(() => notices.slice(before).some(notice => notice.title.endsWith(' session finished')), Boolean, label)
}

export async function savedUpdateTab(h: Harness, directory: string, profileId?: string) {
  const state = profileId ? await h.request('desktop:create-tab', 'new', profileId) : await h.createMain()
  const tab = state.tabs.find(candidate => candidate.id === state.activeTabId)!
  const folder = join(directory, 'session-state', tab.lastSessionId!)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), '{"type":"session.start"}\n')
  return tab
}

export function configure(harness: Harness, directory: string) {
  const profile = createWorkspaceProfile(directory, 'default')
  const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, sessionIdentity: true, toolAllowlist: true,
    supportedOptions: ['--mode', '--agent', '--worktree', '--remote', '--remote-export', '--no-remote', '--no-remote-export'] }
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  return { profile, capabilities }
}

export function configureWsl(h: Harness, trayEnabled = DEFAULT_DESKTOP_CONFIG.trayEnabled): WorkspaceProfile {
  const profile = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  return profile
}

export function titleGate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

export async function switchFixture(run: (h: Harness, root: string, profile: WorkspaceProfile, clipboard: ReturnType<Harness['mockSwitchClis']>) => Promise<void>) {
  await fixture(async (h, root) => {
    const homes = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTIGRAVITY_GEMINI_DIR']
    const previous = homes.map(key => process.env[key])
    try {
      for (const key of homes) process.env[key] = join(root, key)
      const { profile } = configure(h, root)
      h.createTestWindow()
      h.mockOtherCliSideChat()
      await run(h, root, profile, h.mockSwitchClis())
    } finally {
      homes.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key]
        else process.env[key] = previous[index]
      })
    }
  })
}

export const previewSwitch = (h: Harness, tabId: string) => h.request<AgentSwitchPreview>('desktop:preview-agent-switch', tabId)

/** Copilot keeps a session's name in `<COPILOT_HOME>/session-state/<id>/workspace.yaml`; the fixture's COPILOT_HOME is `directory`. */
export async function writeSessionName(directory: string, sessionId: string, name: string): Promise<void> {
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  const file = join(directory, 'session-state', sessionId, 'workspace.yaml')
  await writeFile(file, `id: ${sessionId}\nname: ${name}\nuser_named: false\n`)
  // The app compares this time with its own clock, which `passTime` may have moved.
  await utimes(file, new Date(), new Date())
}

export async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string, timeoutMs = 8_000): Promise<T> {
  const end = Date.now() + timeoutMs
  let value = await read()
  while (!done(value)) {
    if (Date.now() > end) throw new Error(`Timed out: ${label} (last: ${JSON.stringify(value)})`)
    await new Promise((resolve) => setTimeout(resolve, 100))
    value = await read()
  }
  return value
}

export { passTime } from './fixtures/test-clock.js'

/** Real time, for a check that nothing happens by itself. To get past a quiet period of the app, use `passTime`. */
export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function checkoutGate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

/** A linked worktree of the repository at `directory`, made of the files git would write (no git needed). Canonical path. */
export async function linkedWorktree(directory: string, name: string, branch: string): Promise<string> {
  const gitDir = join(directory, '.git', 'worktrees', name)
  const root = join(directory, name)
  await mkdir(gitDir, { recursive: true })
  await mkdir(root, { recursive: true })
  await writeFile(join(root, '.git'), `gitdir: ${gitDir}\n`)
  await writeFile(join(gitDir, 'gitdir'), `${join(root, '.git')}\n`)
  await writeFile(join(gitDir, 'commondir'), '../..\n')
  await writeFile(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
  return realPathNative(root)
}

export const sameFolderText = (left: string | null, right: string): boolean => left !== null && left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase()

export function wslCreationPlan(name: string, start = 'b'.repeat(40)) {
  return { name, main: '/home/u/repo', path: '/home/u/repo.worktrees/' + name, start, repository: 'a'.repeat(64) }
}

export const meetingProject = () => createWorkspaceProfile({
  name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo',
}, 'default', 'continue')

export async function worktreeRepository(directory: string, git: string) {
  const globalConfig = join(directory, 'gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
  const plain = (cwd: string, ...args: string[]): string => execFileSync(git, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const repo = join(directory, 'project')
  await mkdir(repo, { recursive: true })
  if (!(await access(join(repo, '.git')).then(() => true, () => false))) {
    plain(repo, 'init', '-q')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    plain(repo, 'add', '.')
    plain(repo, 'commit', '-q', '-m', 'init')
  }
  return { repo, plain }
}

/**
 * A worktree session as the desktop starts one, with real git: the project folder holds a repository, the CLI is told
 * `--worktree=<name>`, and the worktree it would make is made here, at `<repo>.worktrees\<name>`, before the session
 * reports running there.
 */
export async function startWorktreeSession(harness: Harness, directory: string, git: string): Promise<{ tabId: string; repo: string; worktree: string; name: string }> {
  const { repo, plain } = await worktreeRepository(directory, git)
  const before = harness.spawns.length
  const opened = await harness.request('desktop:create-tab', 'new', (await harness.request('desktop:get-state')).activeProfileId, 'Fix it', { worktree: true }) as DesktopState
  const tabId = opened.activeTabId!
  const name = harness.spawns[before]!.args.find((arg) => arg.startsWith('--worktree='))!.slice('--worktree='.length)
  const worktree = join(`${repo}.worktrees`, name)
  plain(repo, 'worktree', 'add', '-q', '-b', name, worktree, 'HEAD')
  const sessionId = randomSessionId()
  await mkdir(join(directory, 'session-state', sessionId), { recursive: true })
  await writeFile(join(directory, 'session-state', sessionId, 'events.jsonl'),
    JSON.stringify({ type: 'session.start', data: { sessionId, startTime: new Date().toISOString(), context: { cwd: worktree } } }) + '\n')
  await waitFor(async () => (await harness.request('desktop:get-state')).tabs.find((tab) => tab.id === tabId)?.worktree?.name, (value) => value === name, 'the tab shows its worktree')
  return { tabId, repo, worktree, name }
}

export function randomSessionId(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** GitHub for a rule on new pull requests: `open` adds one that opened just now. */
export function pullRequestGithub(h: Harness, head: () => string) {
  const pulls: { id: number; number: number; state: string; title: string; draft: boolean; created_at: string; user: { id: number }; head: { repo: { id: number } } }[] = []
  let read = (): void => {}
  const api = async (path:string) => {
    if (path === 'user') return { id: 8, login: 'viewer' }
    if (path === 'users/author') return { id: 7, login: 'author' }
    if (path === 'repos/owner/repo') return { default_branch: 'main' }
    if (path === 'repos/owner/repo/commits/main') return { sha: head() }
    if (path === 'repos/owner/repo/pulls?state=open&per_page=100') { read(); return [structuredClone(pulls)] }
    throw new Error('Unexpected GitHub read ' + path)
  }
  h.setGithubApi(api)
  return { api, pulls, onRead(work: () => void) { read = work }, open(...numbers: number[]) {
    for (const number of numbers) pulls.push({ id: number, number, state: 'open', title: 'untrusted-title', draft: false,
      created_at: new Date(Date.now() + 5_000).toISOString(), user: { id: 7 }, head: { repo: { id: 99 } } })
  } }
}
export async function automaticReviews(rules: import('./workflow-automations.js').WorkflowAutomations, projectId: string, cli: 'copilot' | 'codex' | 'auto', slots = 1) {
  await rules.configure(projectId, 'owner/repo', 'opened-pr', ['author'], undefined, undefined, cli === 'auto' ? { cli, model: '', reasoningEffort: '' } : { cli, model: 'model', reasoningEffort: 'high' })
  const rule = rules.rules()[0]!
  if (slots !== 1) rules.setLimits(rule.id, rule.revision, '', 3, slots, true)
  await rules.setMode(rule.id, 'automatic', rule.revision, rules.projectLimits(projectId).version, true)
}
export const REVIEW_PROMPT = /^(--interactive=\/|\$)review-pr https:\/\/github\.com\/owner\/repo\/pull\/(\d+) once, at its current head/

/** A WSL project whose Linux answers for the review's steps; `answers` replaces one. */
export async function linuxReviews(h: Harness, directory: string, preset: 'default' | 'full-access' | 'read-only' = 'default') {
  const { profile: active, capabilities } = configure(h, directory)
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, preset, 'continue')
  project.name = 'repo'
  project.otherCli = { codex: { approval: 'allow-all' } }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [active, project], activeProfileId: active.id }, capabilities)
  const start = 'b'.repeat(40), tip = 'c'.repeat(40)
  const guide = bundledGuideHash(await readWslSkillBundle(resolve('resources', 'pr-workflows'), false), 'review-pr')
  const asked: { op: string; root?: string; request: Record<string, unknown> }[] = []
  const answers: Record<string, (request: Record<string, unknown>) => unknown> = {}
  const nameOf = (path: unknown) => String(path).split('/').at(-1)!
  const usual: typeof answers = {
    'rule-preflight': () => ({ repository: 'owner/repo', start }),
    'worktree-prepare': ({ name, start }) => wslCreationPlan(String(name), start as string | undefined),
    worktree: ({ name }) => ({ path: '/home/u/repo.worktrees/' + name, proof: 'e'.repeat(64) }),
    worktrees: ({ path }) => path === undefined ? [] : [{ path, name: nameOf(path), branch: nameOf(path) }],
    'rule-worktree': ({ root }) => ({ repository: 'owner/repo', head: start, branch: nameOf(root), guide }),
    launch: ({ session }) => {
      const { cli } = session as { cli: string }
      return { program: '/usr/bin/' + cli, args: ['--linux'], version: '1.0.105', warning: null, sessionId: null,
        workflows: { tools: '/home/u/.copilot-desktop-workflows/' + 'd'.repeat(64), installed: ['review-pr'] } }
    },
  }
  h.stubWsl(async (id, request, root) => {
    assert.equal(id, project.id)
    if (request.op === 'workflow-read') {
      const handler=answers[request.op]
      if (handler) return handler(request)
      return {owner:'f'.repeat(64),data:await github.api(request.path!)}
    }
    asked.push({ op: request.op, ...(root ? { root } : {}), request: request as unknown as Record<string, unknown> })
    const answer = answers[request.op] ?? usual[request.op]
    if (!answer) throw new Error('No Linux here')
    return answer({ ...request, root })
  }, path => path)
  h.startableWsl()
  const github = pullRequestGithub(h, () => tip), rules = await h.reviewRules()
  h.setGithubApi(async () => { throw new Error('Windows gh must not be used for WSL rules') })
  return { active, project, asked, answers, github, rules, start, tip, guide }
}

export async function localReviewBranches(h: Harness, repo: string): Promise<void> {
  const runner = (await h.meetingGitRunner())!
  const run = runner.run.bind(runner)
  runner.run = options => {
    if (options.args[0] === 'ls-remote') {
      assert.deepEqual(options.args.slice(0, 3), ['ls-remote', '--heads', '--'])
      return run({ ...options, args: [...options.args.slice(0, 3), repo, ...options.args.slice(4)] })
    }
    return run(options)
  }
}

export const CODEX_FORK = '33333333-3333-4333-8333-333333333333'

/** Linux CLIs that report these percentages. One without a percentage reports no limit; the ones in `broken` cannot start. */
export function linuxLimits(answers: Record<string, (request: Record<string, unknown>) => unknown>, left: Partial<Record<SessionCli, number>>, broken: Partial<Record<SessionCli, string>> = {}) {
  answers.clis = () => SESSION_CLIS.map(cli => ({ cli, label: cli, version: '9.9.9', error: broken[cli] ?? null }))
  answers.limits = ({ cli }) => {
    const remainingPercent = left[cli as SessionCli]
    return { ...emptyCliQuotaSnapshot(cli as SessionCli, true), source: 'check', staleReason: null, updatedAt: new Date().toISOString(), windows: remainingPercent === undefined ? []
      : [{ id: 'five_hour', label: '5h', usedPercent: 100 - remainingPercent, remainingPercent, windowMinutes: 300, resetsAt: null }] }
  }
}
