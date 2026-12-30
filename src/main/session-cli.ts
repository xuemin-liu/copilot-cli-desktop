// No imports: the renderer bundles this file for the new-session dialog, so it must not reach Node modules.

/** The CLI a session tab runs. Copilot CLI is the default and the only one the desktop integrates with in depth. */
export type SessionCli = 'copilot' | OtherCli
/** A CLI other than Copilot: its tab runs the CLI's own terminal interface. */
export type OtherCli = typeof OTHER_CLIS[number]

export const OTHER_CLIS = ['claude', 'codex', 'antigravity'] as const
export const SESSION_CLIS = ['copilot', ...OTHER_CLIS] as const

/** Stands for the CLI with the most of its limit left when a session starts. It is a choice only: no tab ever runs it. */
export const AUTO_CLI = 'auto'
export type CliChoice = SessionCli | typeof AUTO_CLI
export const CLI_CHOICES = [...SESSION_CLIS, AUTO_CLI] as const

/**
 * CLIs supported by hidden temporary PR reviews and review meetings.
 */
export const SUPPORTED_REVIEWER_CLIS = ['copilot', 'claude', 'codex', 'antigravity'] as const
export type ReviewerCli = typeof SUPPORTED_REVIEWER_CLIS[number]
export const DEFAULT_REVIEWER_CLIS: readonly ReviewerCli[] = ['copilot']

export function isReviewerCli(value: unknown): value is ReviewerCli {
  return SUPPORTED_REVIEWER_CLIS.some((cli) => cli === value)
}

/**
 * Normalize a persisted reviewer CLI list. Malformed or unsupported entries are dropped, order follows
 * `SUPPORTED_REVIEWER_CLIS`, and an empty or missing value falls back to `fallback`.
 */
export function normalizeReviewerClis(
  value: unknown,
  fallback: readonly ReviewerCli[] = DEFAULT_REVIEWER_CLIS,
): ReviewerCli[] {
  if (!Array.isArray(value)) return [...fallback]
  const wanted = new Set<ReviewerCli>()
  for (const item of value) if (isReviewerCli(item)) wanted.add(item)
  if (wanted.size === 0) return [...fallback]
  return SUPPORTED_REVIEWER_CLIS.filter((cli) => wanted.has(cli))
}

const LABELS: Record<SessionCli, string> = {
  copilot: 'Copilot CLI',
  claude: 'Claude Code',
  codex: 'Codex CLI',
  antigravity: 'Antigravity CLI',
}

export function sessionCliLabel(cli: SessionCli | undefined): string {
  return LABELS[cli ?? 'copilot']
}

export function cliChoiceLabel(choice: CliChoice): string {
  return choice === AUTO_CLI ? 'Auto' : LABELS[choice]
}

/** Said wherever Auto is saved for unattended work, because the person approves more than one CLI. */
export const AUTO_CLI_SCOPE = 'Auto may use any of the four CLIs, including one you install later.'

export function isOtherCli(value: unknown): value is OtherCli {
  return OTHER_CLIS.some((cli) => cli === value)
}

/**
 * Manual update guidance. The appropriate command can depend on how the CLI was installed.
 */
export const OTHER_CLI_UPDATES: Record<OtherCli, { command: string; url: string }> = {
  claude: { command: 'claude update', url: 'https://code.claude.com/docs/en/setup#update-claude-code' },
  codex: { command: 'codex update', url: 'https://github.com/openai/codex#readme' },
  antigravity: { command: 'agy update', url: 'https://antigravity.google/docs/cli/troubleshooting/' },
}

/**
 * What the tabs running other CLIs started with, as one value that changes whenever such a tab starts, restarts with
 * another version or closes. Empty when no tab runs another CLI.
 */
export function otherCliLaunchKey(tabs: readonly { cli?: OtherCli; cliVersion: string | null }[]): string {
  return tabs.filter((tab) => tab.cli !== undefined).map((tab) => `${tab.cli}@${tab.cliVersion ?? ''}`).sort().join('\n')
}

/** What the new-session dialog shows for each CLI a tab can run: whether it was found, and how to get it when not. */
export interface SessionCliChoice {
  cli: SessionCli
  label: string
  version: string | null
  /** Why it cannot be started; null when it can. */
  error: string | null
}

/** Availability is independent of installation, model discovery and running tabs. */
export function disabledCliList(value: unknown): SessionCli[] {
  if (!Array.isArray(value) || value.some(cli => !SESSION_CLIS.includes(cli))) return []
  return SESSION_CLIS.filter(cli => value.includes(cli))
}

export function validateDisabledClis(value: unknown): SessionCli[] {
  const list = disabledCliList(value)
  if (!Array.isArray(value) || list.length !== value.length) throw new Error('Invalid disabled CLI list')
  return list
}

export function disabledCliReason(cli: SessionCli): string {
  return sessionCliLabel(cli) + ' is disabled. Enable it in Settings → Enabled CLIs.'
}

export class CliDisabledError extends Error {
  constructor(cli: SessionCli) { super(disabledCliReason(cli)) }
}

export function defaultSessionCli(choices: readonly SessionCliChoice[], disabled: readonly SessionCli[]): SessionCli | undefined {
  return SESSION_CLIS.find(cli => !disabled.includes(cli) && choices.some(choice => choice.cli === cli && !choice.error))
}

/** Keep saved rows editable, including ones restored from an inactive workspace override. */
export function validateReviewerChoices(disabled: readonly SessionCli[], entries: readonly { id: string; cli: ReviewerCli }[],
  previous: readonly { id: string; cli: ReviewerCli }[]): void {
  for (const { id, cli } of entries) {
    if (disabled.includes(cli) && !previous.some(row => row.id === id && row.cli === cli)) throw new CliDisabledError(cli)
  }
}
