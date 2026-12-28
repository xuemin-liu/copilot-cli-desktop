// Runs only under Linux Node inside the chosen distribution.
import { CheckoutFailure, checkoutFailure } from './checkout-failure.js'
import { checkoutRunner, type CheckoutContext } from './checkout-git.js'
import { checkoutBudget } from './wsl-checkout.js'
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

/** Legacy requests keep their original total, below the client's 90-second limit. */
export const RULE_PREFLIGHT_MS = 60_000

/** Replaced in tests, which have no Linux distribution. */
export interface RulePreflightSteps {
  directories?: readonly string[]
  git(signal: AbortSignal): Promise<{ supported: boolean; runner: Pick<GitRunner, 'run'> } | null>
  trust: Pick<GitTrustStore, 'isTrusted' | 'areIncludesApproved'>
  checkout?: typeof readRuleCheckout
  layout?: (root: string, git: { runner: Pick<GitRunner, 'run'> }) => Promise<unknown>
  cli?: typeof checkCli
  github?: typeof checkGithub
  skill?: (request: Request) => Promise<boolean>
}

/** Everything that can refuse a rule's review in this workspace, checked before a worktree exists. */
export async function rulePreflight(root: string, request: Request, steps: RulePreflightSteps, total?: number, parent?: AbortSignal): Promise<RuleCheckout | { problem: RuleProblem }> {
  const budget = checkoutBudget(request)
  const started = performance.now()
  const deadline = started + (total ?? budget?.workerMs ?? RULE_PREFLIGHT_MS)
  const gitDeadline = started + (budget?.reads ?? RULE_PREFLIGHT_MS)
  const step = async <T>(ms: number, problem: RuleProblem, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController()
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
    const gitStep = problem === 'git' || problem === 'checkout' || problem === 'layout'
    const limit = Math.max(0, Math.min(ms, deadline - performance.now()))
    const timeout = () => budget && gitStep
      ? checkoutFailure('preflight', 'timeout', budget.reads, performance.now() - started)
      : new RuleRefusal('timeout')
    if (!limit) throw timeout()
    signal.throwIfAborted()
    const timer = setTimeout(() => controller.abort(timeout()), limit)
    // Let Git acknowledge a user cancellation with the actual command and elapsed time.
    // The step deadline still cuts off a stalled filesystem or a helper ignoring the signal.
    const cutoff = gitStep ? controller.signal : signal
    let cancel!: () => void
    const late = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(cutoff.reason)
      cutoff.addEventListener('abort', cancel, { once: true })
    })
    try { return await Promise.race([work(signal), late]) }
    catch (error) {
      if (error instanceof CheckoutFailure) throw error
      if (error instanceof WslToolDirectoryError) throw new RuleRefusal('tool-path')
      throw error instanceof RuleRefusal ? error : new RuleRefusal(problem)
    }
    finally { clearTimeout(timer); cutoff.removeEventListener('abort', cancel) }
  }
  try {
    const remaining = (legacy: number) => budget ? gitDeadline - performance.now() : legacy
    const context = (signal: AbortSignal): CheckoutContext | undefined => budget ? { ...budget.limits, signal } : undefined
    const git = await step(remaining(10_000), 'git', signal => steps.git(signal))
    if (!git?.supported) throw new RuleRefusal('git')
    const found = await step(remaining(20_000), 'checkout', signal =>
      (steps.checkout ?? readRuleCheckout)(root, git.runner, steps.trust, { head: request.head, branch: request.branch },
        { exactRoot: true, signal, context: context(signal) }))
    // What the worktree itself will ask. Its refusal would come after the start was recorded.
    await step(remaining(10_000), 'layout', signal => (steps.layout ?? linuxMainCheckout)(root,
      { runner: checkoutRunner(git.runner, context(signal) ?? { signal }) }))
    await step(25_000, 'cli', () => (steps.cli ?? checkCli)(root, request.session, steps.directories))
    await step(15_000, 'gh-auth', signal => (steps.github ?? checkGithub)(signal, steps.directories))
    // Last, because it is the only step that writes. Installing again over the same files changes nothing.
    if (request.session.automatic !== 'investigation' && !await step(15_000, 'skill', () => (steps.skill ?? installSkill)(request))) throw new RuleRefusal('skill')
    return found
  } catch (error) {
    if (error instanceof CheckoutFailure && budget) throw error
    return { problem: error instanceof RuleRefusal ? error.problem : 'checkout' }
  }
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
