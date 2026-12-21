import { isOtherCli, type OtherCli } from './session-cli.js'

export const MAX_SESSION_TITLE_CHARS = 120
export const MAX_SESSION_SUMMARY = 280
const MAX_SLUG_CHARS = 24

/** The name typed for a new session; empty means the default, the project's name. */
export function newSessionTitle(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > 1000) throw new Error('Invalid session title')
  return value.trim().slice(0, MAX_SESSION_TITLE_CHARS) || null
}

/** `desktop-<title slug>`, to which a worktree launch adds `-<6 hex>`. Only characters git accepts in a branch name, bounded. */
export function worktreeNamePrefix(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG_CHARS).replace(/-+$/, '')
  return `desktop-${slug || 'session'}`
}

/** Choices made for one new session in the new-session dialog, over the project's defaults. */
export interface NewSessionOptions {
  /** Start in its own Git worktree; absent means the project's setting for Copilot and the project folder for other CLIs. */
  worktree?: boolean
  /** Start in this existing linked worktree of the project's repository instead; main checks it is one. */
  worktreePath?: string
  /** Use the DevTools settings and Local Overrides every session shares; absent means the Settings default. */
  sharedOverrides?: boolean
  /** Run this CLI in the tab instead of Copilot; absent means Copilot. */
  cli?: OtherCli
}

/** What the new-session dialog holds about where a session starts. */
export interface StartInChoice {
  /** A WSL project. Every session there is new, and the project's own worktree setting does not apply. */
  wsl: boolean
  /** A local project starts a new session, instead of resuming an earlier one where it ran. */
  fresh: boolean
  /** The choice made in the dialog for a new worktree, or null when none was made. */
  worktree: boolean | null
  /** The existing worktree chosen in the dialog, or null. */
  worktreePath: string | null
  /** What a local project does without a choice: its worktree setting, for Copilot. */
  defaultWorktree: boolean
}

/**
 * Where a new session starts, from the dialog's choices: whether the project's existing worktrees are offered, which one
 * is chosen, whether a new one is made, and what is sent to start it. A WSL project is always fresh, whatever resume mode
 * it took from the Desktop defaults and whichever CLI is chosen, so an existing worktree chosen there is never dropped.
 */
export function newSessionStartIn(choice: StartInChoice): { offersExisting: boolean; existing: string | null; newWorktree: boolean; options: Pick<NewSessionOptions, 'worktree' | 'worktreePath'> } {
  const offersExisting = choice.wsl || choice.fresh
  const existing = offersExisting ? choice.worktreePath : null
  const newWorktree = offersExisting && existing === null && (choice.wsl ? choice.worktree === true : choice.worktree ?? choice.defaultWorktree)
  // Only a choice made in the dialog is sent for a local project; otherwise its setting applies. WSL always says which.
  const options = existing !== null ? { worktreePath: existing }
    : choice.wsl ? { worktree: newWorktree }
      : choice.worktree === null || !choice.fresh ? {} : { worktree: choice.worktree }
  return { offersExisting, existing, newWorktree, options }
}

export function newSessionOptions(value: unknown): NewSessionOptions {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session options')
  const { worktree, worktreePath, sharedOverrides, cli } = value as Record<string, unknown>
  if (cli !== undefined && cli !== 'copilot' && !isOtherCli(cli)) throw new Error('Invalid session options')
  const otherCli = isOtherCli(cli) ? cli : undefined
  if (worktree !== undefined && typeof worktree !== 'boolean') throw new Error('Invalid session options')
  if (worktreePath !== undefined && (typeof worktreePath !== 'string' || worktreePath.length < 1 || worktreePath.length > 4_096
    || [...worktreePath].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))) throw new Error('Invalid session options')
  // A session starts in a new worktree or an existing one, not both.
  if (worktreePath !== undefined && worktree === true) throw new Error('Invalid session options')
  if (sharedOverrides !== undefined && typeof sharedOverrides !== 'boolean') throw new Error('Invalid session options')
  return {
    ...(worktree === undefined ? {} : { worktree }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(sharedOverrides === undefined ? {} : { sharedOverrides }),
    ...(otherCli ? { cli: otherCli } : {}),
  }
}
