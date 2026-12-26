// Runs only under Linux Node inside the chosen distribution.
import { execFile } from 'node:child_process'
import { agentCliHelp, claudeProjectTrusted } from './agent-cli.js'
import { helpListsFlag } from './agent-cli-settings.js'
import { discoverCopilotCapabilities } from './copilot-command.js'
import type { GitRunner } from './git-runner.js'
import type { GitTrustStore } from './git-trust.js'
import { readRuleCheckout, RuleRefusal, type RuleCheckout, type RuleProblem } from './rule-checkout.js'
import { linuxMainCheckout } from './wsl-linux-worktree.js'
import { linuxSession, nativeProgram, resolveCli } from './wsl-linux-session.js'
import { verifyLinuxToolDirectories } from './wsl-linux-tools.js'
import type { WslRequest, WslSession } from './wsl-protocol.js'
import { installWslSkills } from './wsl-skills.js'
import { WslToolDirectoryError } from './wsl-tools.js'

type Request = Extract<WslRequest, { op: 'rule-preflight' }>

/**
 * All of it stays well below the 90 seconds after which the host closes this connection. The Git panel shares the
 * connection, so a step that hangs here must never end a commit someone is making.
 */
export const RULE_PREFLIGHT_MS = 60_000

/** Replaced in tests, which have no Linux distribution. */
export interface RulePreflightSteps {
  directories?: readonly string[]
  git(): Promise<{ supported: boolean; runner: Pick<GitRunner, 'run'> } | null>
  trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
  checkout?: typeof readRuleCheckout
  layout?: (root: string, git: { runner: Pick<GitRunner, 'run'> }) => Promise<unknown>
  cli?: typeof checkCli
  github?: typeof checkGithub
  skill?: (request: Request) => Promise<boolean>
}

/** Everything that can refuse a rule's review in this workspace, checked before a worktree exists. */
export async function rulePreflight(root: string, request: Request, steps: RulePreflightSteps, total = RULE_PREFLIGHT_MS): Promise<RuleCheckout | { problem: RuleProblem }> {
  const deadline = Date.now() + total
  const step = async <T>(ms: number, problem: RuleProblem, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new RuleRefusal('timeout')); controller.abort() }, Math.max(0, Math.min(ms, deadline - Date.now())))
    })
    try { return await Promise.race([work(controller.signal), late]) }
    catch (error) {
      if (error instanceof WslToolDirectoryError) throw new RuleRefusal('tool-path')
      throw error instanceof RuleRefusal ? error : new RuleRefusal(problem)
    }
    finally { clearTimeout(timer) }
  }
  try {
    const git = await step(10_000, 'git', () => steps.git())
    if (!git?.supported) throw new RuleRefusal('git')
    const found = await step(20_000, 'git', signal =>
      (steps.checkout ?? readRuleCheckout)(root, git.runner, steps.trust, { head: request.head, branch: request.branch }, { exactRoot: true, signal }))
    // What the worktree itself will ask. Its refusal would come after the start was recorded.
    await step(10_000, 'layout', () => (steps.layout ?? linuxMainCheckout)(root, git))
    await step(25_000, 'cli', () => (steps.cli ?? checkCli)(root, request.session, steps.directories))
    await step(15_000, 'gh-auth', signal => (steps.github ?? checkGithub)(signal, steps.directories))
    // Last, because it is the only step that writes. Installing again over the same files changes nothing.
    if (request.session.automatic !== 'investigation' && !await step(15_000, 'skill', () => (steps.skill ?? installSkill)(request))) throw new RuleRefusal('skill')
    return found
  } catch (error) { return { problem: error instanceof RuleRefusal ? error.problem : 'git' } }
}

async function checkCli(root: string, session: WslSession, directories: readonly string[] = []): Promise<void> {
  const { cli } = session
  // Git and the help probes can each outlive an installation. Recheck before each fresh lookup.
  await verifyLinuxToolDirectories(directories)
  const resolution = await resolveCli(cli).catch(() => null)
  if (!resolution?.version) throw new RuleRefusal('cli')
  if (cli === 'copilot') {
    if ('cli' in resolution) throw new RuleRefusal('cli')
    const { probeFailed, supportedOptions } = await discoverCopilotCapabilities(resolution)
    if (probeFailed || !supportedOptions.includes('--interactive')) throw new RuleRefusal('prompt')
  } else {
    if (!('cli' in resolution)) throw new RuleRefusal('cli')
    if (cli === 'antigravity' && !helpListsFlag(await agentCliHelp(resolution) ?? '', '--prompt-interactive')) throw new RuleRefusal('prompt')
    if (cli === 'claude' && !await claudeProjectTrusted([root])) throw new RuleRefusal('claude-trust')
  }
  // The same command the session starts with, so an option this CLI refuses is found now and not in a finished worktree.
  await verifyLinuxToolDirectories(directories)
  await linuxSession(root, session).catch(() => { throw new RuleRefusal('settings') })
}

/** Asks GitHub who is signed in. Only whether that worked leaves this function. */
async function checkGithub(signal: AbortSignal, directories: readonly string[] = []): Promise<void> {
  await verifyLinuxToolDirectories(directories)
  const gh = await nativeProgram('gh', process.env)
  if (!gh) throw new RuleRefusal('gh')
  const id = await new Promise<string>((resolve, reject) => {
    execFile(gh, ['api', 'user', '--hostname', 'github.com', '--jq', '.id'], {
      signal, timeout: 15_000, maxBuffer: 64 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    }, (error, stdout) => { if (error) reject(new RuleRefusal('gh-auth')); else resolve(stdout.trim()) })
  })
  if (!/^[1-9]\d*$/.test(id)) throw new RuleRefusal('gh-auth')
}

async function installSkill({ session, skills }: Request): Promise<boolean> {
  return (await installWslSkills(session.cli, skills))?.installed.includes(session.automatic === 'delivery' ? 'deliver-pr' : 'review-pr') === true
}
