/**
 * What Auto stands for right now: the CLI with the most of its limit left, in this workspace, on this computer or in its
 * WSL distribution.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite. The ranking itself is in auto-cli.ts.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  AUTO_WAIT_MS,
  type AutoCliAnswer,
  autoReason,
  type AutoRank,
  type AutoRefusal,
  autoRefusals,
  profileCliModel,
  rankAutoClis,
  worthAsking,
} from './auto-cli.js'
import {
  disabledCliReason,
  OTHER_CLIS,
  type SessionCli,
  type SessionCliChoice,
} from './session-cli.js'
import type { WorkspaceProfile } from './types.js'
import { WslLimits } from './wsl-limits.js'
import { wsl } from './main.js'
import {
  cliQuotaService,
  desktopConfig,
  tabsState,
} from './main-variables.js'
import { listSessionClis } from './main-other-cli.js'

const wslLimits = new WslLimits(target => wsl.tools.selection(target).directories)

function lastUsedCli(projectId: string): SessionCli | null {
  const tabs = tabsState.tabs.filter(tab => tab.workspaceProfileId === projectId && !tab.reviewer && !tab.tempReviewer && !tab.sideChat && !tab.remote)
  return tabs.length ? tabs.reduce((last, tab) => tab.lastActivityAt > last.lastActivityAt ? tab : last).cli ?? 'copilot' : null
}

async function rank(profile: WorkspaceProfile, clis: readonly SessionCli[], wait: boolean): Promise<{ ranks: AutoRank[]; settled: boolean }> {
  const { showCliUsage } = desktopConfig, { wsl: target } = profile
  // Off means that Desktop reads no usage at all, not only that it shows none.
  if (!showCliUsage) wslLimits.clear()
  const candidates = () => clis.filter(cli => !desktopConfig.disabledClis.includes(cli)).map(cli => ({
    cli, model: profileCliModel(profile, cli),
    snapshot: !showCliUsage ? null : target ? wslLimits.snapshot(target, cli) : cliQuotaService?.reading(cli) ?? null,
  }))
  const old = showCliUsage ? candidates().filter(candidate => worthAsking(candidate,
    target ? wslLimits.asked(target, candidate.cli) : cliQuotaService?.asked(candidate.cli), Date.now())) : []
  if (wait && old.length) {
    let timer: NodeJS.Timeout | undefined
    const reads = old.map(({ cli }) => target ? wslLimits.read(target, cli, () => wsl.forProfile(profile.id)) : cliQuotaService?.readLimits(cli))
    await Promise.race([Promise.all(reads), new Promise(resolve => { timer = setTimeout(resolve, AUTO_WAIT_MS) })])
    clearTimeout(timer)
  }
  return { ranks: rankAutoClis(candidates(), lastUsedCli(profile.id), Date.now()), settled: wait || !old.length }
}

const unavailable = (choices: readonly SessionCliChoice[]): AutoRefusal[] => choices.flatMap(({ cli, error }) => {
  const why = desktopConfig.disabledClis.includes(cli) ? disabledCliReason(cli) : error?.split('\n', 1)[0]
  return why ? [{ cli, why }] : []
})

/** For the new-session dialog. Without `wait`, what is known already. */
export async function answerAutoCli(profile: WorkspaceProfile, wait: boolean): Promise<AutoCliAnswer> {
  const choices = await (profile.wsl ? wsl.forProfile(profile.id).call({ op: 'clis' }) : listSessionClis())
  const { ranks, settled } = await rank(profile, choices.filter(choice => !choice.error).map(choice => choice.cli), wait)
  const best = ranks[0]
  return best ? { cli: best.cli, reason: autoReason(best, ranks, desktopConfig.showCliUsage), settled }
    : { cli: null, reason: 'No CLI can start here. ' + autoRefusals(unavailable(choices)), settled: true }
}

/**
 * For a session nobody is there to answer: the installed CLIs in the order to try them, and why each of the others is left
 * out. In WSL this covers all that Linux checks at the launch. On this computer the caller checks each CLI itself.
 */
export async function rankUnattendedClis(profile: WorkspaceProfile, settings: (cli: SessionCli) => WorkspaceProfile) {
  const choices = profile.wsl ? await wsl.forProfile(profile.id).call({ op: 'clis',
    unattended: Object.fromEntries(OTHER_CLIS.map(cli => [cli, settings(cli).otherCli?.[cli] ?? {}])) }) : await listSessionClis()
  const { ranks } = await rank(profile, choices.filter(choice => !choice.error).map(choice => choice.cli), true)
  return { ranks, refused: unavailable(choices), reason: (one: AutoRank) => autoReason(one, ranks, desktopConfig.showCliUsage) }
}
