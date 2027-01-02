/**
 * Preparing a session launch: session tools, the spawn plan and its arguments, and fan-out constants.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type { PreparedSessionBridge } from './project-tools.js'
import { randomUUID } from 'node:crypto'
import {
  access,
  mkdir,
  readdir,
  rm,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import {
  buildPermissionArgs,
  type PermissionCapabilities,
  type PermissionPreset,
} from './permission-presets.js'
import type { PtySession } from './pty-session.js'
import {
  type AgentCliResolution,
  codexAcceptsMcpOverride,
} from './agent-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { worktreeNameFor } from './session-store-discovery.js'
import { inspectSessionWorktree } from './git-discovery.js'
import type { SessionWorktreeInfo } from './types.js'
import { realPathNative } from './real-path.js'
import { isSameOrInside } from './host-path.js'
import {
  buildResumeArgs,
  type ResumeMode,
} from './resume-args.js'
import {
  checkedSessionLaunchArgs,
  type SessionLaunchConfig,
} from './session-launch.js'
import type { WorkspaceProfile } from './types.js'
import {
  browserSessionPaths,
  prepareBrowserSessionEnvironment,
} from './browser-session.js'
import { prepareCodexTerminalMcp } from './codex-terminal-mcp.js'
import {
  prepareCodexSettingsMcp,
  prepareSettingsShellHelper,
  settingsCopilotFallbackInstructions,
  writeClaudeSettingsMcpConfig,
  writeCopilotSettingsMcpConfig,
} from './settings-mcp-config.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  sessionBrowserAllowed,
  sessionDesktopAllowed,
  sessionSettingsAllowed,
  sessionTerminalAllowed,
  type SessionToolsPolicy,
  type SettingsPolicyInput,
} from './session-tools-policy.js'
import {
  LinuxDesktopControl,
  prepareLinuxDesktopSession,
} from './linux-desktop-control.js'
import { prepareDesktopControlSessionEnvironment } from './desktop-control-session.js'
import { logBrowserError } from './main-tool-windows.js'
import {
  projectTools,
} from './main.js'
import {
  copilotCapabilities,
  desktopConfig,
} from './main-variables.js'
import { desktopControl } from './main-desktop-control-start.js'
import { DESKTOP_STOP_SHORTCUT_LABEL } from './main-state.js'
import { browserSessionRoot } from './main-paths.js'

export interface SessionToolLaunch {
  env: NodeJS.ProcessEnv
  bridge: PreparedSessionBridge
  terminalArgs: string[]
  settingsArgs: string[]
  settingsLaunchInstance?: string
}

export async function prepareSessionTools(tabId: string, profileId: string, policy: SettingsPolicyInput,
  environment: NodeJS.ProcessEnv = {}, launch?: { resolution: AgentCliResolution; cwd: string }): Promise<SessionToolLaunch | null> {
  if (!sessionBrowserAllowed(policy)) return null
  const env = await prepareBrowserSessionEnvironment(browserSessionRoot(), tabId, environment, logBrowserError, {
    isolated: true, terminal: policy.cli === 'codex' || sessionTerminalAllowed(policy), copilotInstructions: !policy.cli,
  })
  const endpoint = env.COPILOT_DESKTOP_BROWSER_STATE!
  const directory = dirname(endpoint)
  const settingsEligible = sessionSettingsAllowed(policy) && !(!policy.cli && copilotCapabilities.probeFailed)
  const settingsLaunchInstance = settingsEligible ? randomUUID() : undefined
  try {
    const windowsCodex = process.platform === 'win32' && policy.cli === 'codex' && launch
    const terminalArgs = windowsCodex ? await prepareCodexTerminalMcp(directory,
      (args, name) => codexAcceptsMcpOverride(windowsCodex.resolution, args, name, windowsCodex.cwd)).catch(() => []) : []
    if (windowsCodex && !terminalArgs.length) logBrowserError('Codex terminal MCP setup failed. Only the shell helper is available. Check Codex MCP support and restart the session.')
    const bridge = await projectTools().prepareBridge(tabId, profileId, endpoint, directory, Boolean(env.COPILOT_DESKTOP_TERMINAL_HELPER),
      windowsCodex ? terminalArgs.length > 0 : undefined, settingsLaunchInstance)
    let settingsArgs: string[] = []
    let settingsEnv: NodeJS.ProcessEnv = {}
    if (settingsLaunchInstance && bridge.settingsToken && bridge.settingsStatePath) {
      try {
        if (policy.cli === 'claude') {
          settingsArgs = await writeClaudeSettingsMcpConfig(directory, bridge.port, bridge.settingsToken)
        } else if (policy.cli === 'codex' && launch) {
          const prepared = await prepareCodexSettingsMcp(
            directory,
            bridge.port,
            bridge.settingsToken,
            (args, server, url, bearerTokenEnvVar, tools) => codexAcceptsMcpOverride(
              launch.resolution,
              args,
              server,
              launch.cwd,
              { requiredSettingsServer: { url, bearerTokenEnvVar, tools } },
            ),
            (args, server) => codexAcceptsMcpOverride(launch.resolution, args, server, launch.cwd),
          )
          settingsArgs = prepared.args
          settingsEnv = prepared.env
        } else if (policy.cli === 'antigravity') {
          const helper = await prepareSettingsShellHelper(directory, bridge.settingsStatePath)
          settingsEnv = helper.env
        } else if (!policy.cli) {
          if (copilotCapabilities.additionalMcpConfig) {
            settingsArgs = await writeCopilotSettingsMcpConfig(directory, bridge.port, bridge.settingsToken)
          } else {
            const helper = await prepareSettingsShellHelper(directory, bridge.settingsStatePath)
            settingsEnv = helper.env
            const instructionsDir = join(directory, '.github', 'instructions')
            await mkdir(instructionsDir, { recursive: true })
            await writeFileAtomic(join(instructionsDir, 'settings-tools.instructions.md'), settingsCopilotFallbackInstructions(process.platform))
          }
        }
      } catch (error) {
        logBrowserError(`Could not prepare Desktop settings tools for ${tabId}: ${String(error)}`)
      }
    }
    return {
      env: { ...env, ...settingsEnv },
      bridge,
      terminalArgs,
      settingsArgs,
      ...(settingsLaunchInstance ? { settingsLaunchInstance } : {}),
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(error => logBrowserError(String(error)))
    throw error
  }
}

export function sessionToolSetupFailed(error: unknown): null {
  logBrowserError(`Could not prepare this session's browser tools: ${String(error)}`)
  return null
}

export function sessionToolEnv(tools: SessionToolLaunch | null, desktop: NodeJS.ProcessEnv | null = null): NodeJS.ProcessEnv {
  return { ...tools?.env, ...(desktop ? {
    COPILOT_DESKTOP_CONTROL_STATE: desktop.COPILOT_DESKTOP_CONTROL_STATE,
    COPILOT_DESKTOP_CONTROL_HELPER: desktop.COPILOT_DESKTOP_CONTROL_HELPER,
  } : {}) }
}

/** A session gets desktop control's helper when Settings allows it and the session can run shell commands on this computer. */
export async function prepareDesktopControlEnvironment(tabId: string, policy: SessionToolsPolicy, environment: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv | null> {
  if (!desktopControl || !desktopConfig.desktopControl || !sessionDesktopAllowed(policy)) return null
  if (desktopControl instanceof LinuxDesktopControl) return prepareLinuxDesktopSession(dirname(environment.COPILOT_DESKTOP_BROWSER_STATE!), environment)
  return prepareDesktopControlSessionEnvironment(browserSessionPaths(browserSessionRoot(), tabId).directory, DESKTOP_STOP_SHORTCUT_LABEL, environment)
}

export interface SessionSpawnPlan {
  file: string
  cliVersion: string
  cwd: string
  env: NodeJS.ProcessEnv
  prefixArgs: string[]
  attachmentPaths: string[]
  launch: SessionLaunchConfig
  permissionPreset: PermissionPreset
  permissionCapabilities: PermissionCapabilities
  secretArgs: string[]
  connectSessionId: string | null
  sessionTitle: string
  /** False when nobody named the session: no `--name`, so Copilot names it from the first prompt. */
  nameSession?: boolean
  /** A fresh launch takes this id instead of a new one: a session that was never stored keeps its id. */
  sessionId?: string
  /** A resume moves the session to this folder (`-C`) instead of the one Copilot last ran it in: set after a repair. */
  changeDirectory?: string
}

/** Whether Copilot has any session to resume: with none, `--continue` and the picker open a new conversation. */
export async function anyCopilotSessionStored(): Promise<boolean> {
  const root = copilotSessionRoot(process.env)
  let entries: string[]
  try { entries = await readdir(root) } catch { return false }
  for (const entry of entries) {
    try { await access(join(root, entry, 'events.jsonl')); return true } catch { /* not a stored session */ }
  }
  return false
}

/** Builds the launch arguments and throws if any options
 * aren't supported by this Copilot CLI. `buildSessionLaunchArgs` is pure/sync
 * (`--model`, the effort option and `--worktree` apply only to a fresh session), so this is cheap
 * enough to run twice: once as an early, best-guess check in
 * buildSessionSpawnPlan (before touching any existing process), and again
 * inside finalizeSessionArgs against whichever freshSession turns out to be
 * true once the final resume id is known. */
export function validatedLaunchArgs(launch: SessionLaunchConfig, connectSessionId: string | null, freshSession: boolean): string[] {
  return checkedSessionLaunchArgs(launch, connectSessionId, freshSession, copilotCapabilities)
}

/**
 * Everything that depends on whether the launch is actually starting fresh
 * or resuming a conversation — including which launch flags apply
 * (`--model`, the effort option and `--worktree` apply only to a fresh session; a resume keeps the session's own
 * model and effort) and the identity
 * segment (`--connect`, or `--session-id`+`--name`, or `--resume...`).
 * Pure and synchronous, so it's safe to call again after an async gap (e.g.
 * once a restart's old process has actually stopped and revealed a fresher
 * resume id) without redoing any of buildSessionSpawnPlan's fallible work —
 * and critical to call again rather than reusing an earlier freshSession
 * guess, since that guess and the final one can disagree.
 */
export function finalizeSessionArgs(
  plan: SessionSpawnPlan,
  resumeMode: ResumeMode,
  restoreLastSessionId: string | null,
  imported = false,
  plannedWorktree?: string,
): { args: string[]; freshSession: boolean; deterministicSessionId: string | null; worktreeName: string | null } {
  const resumeArgs = buildResumeArgs({ mode: resumeMode, lastSessionId: restoreLastSessionId })
  const freshSession = !plan.connectSessionId
    && (resumeMode === 'new' || (resumeMode === 'auto-resume' && resumeArgs.length === 0))
  const launchArgs = validatedLaunchArgs(plan.launch, plan.connectSessionId, freshSession || imported)
  // Copilot refuses `--worktree` together with `--session-id`: a worktree session picks its own id, which the desktop
  // then reads back from the session store. `--name` is still accepted.
  const worktreeLaunch = freshSession && !plan.connectSessionId && plan.launch.worktree === true
  // The desktop names the worktree, so the session it starts can be told apart from any other by its cwd.
  const worktreeName = worktreeLaunch ? plannedWorktree ?? worktreeNameFor(plan.sessionTitle) : null
  const deterministicSessionId = freshSession && copilotCapabilities.sessionIdentity && !worktreeLaunch ? plan.sessionId ?? randomUUID() : restoreLastSessionId
  const name = plan.nameSession === false ? [] : [`--name=${plan.sessionTitle}`]
  const identity = plan.connectSessionId
    ? [`--connect=${plan.connectSessionId}`]
    : worktreeLaunch
      ? name
      : freshSession && deterministicSessionId
        ? [`--session-id=${deterministicSessionId}`, ...name]
        : resumeArgs
  const args = [
    ...plan.prefixArgs,
    // Copilot's top navigation (Sessions, Issues, Pull requests, Gists) is
    // mouse-driven. Enable its terminal mouse protocol explicitly so clicks
    // continue to work even if the CLI's default or saved setting is off.
    '--mouse=on',
    ...identity,
    ...(plan.changeDirectory && !freshSession && !plan.connectSessionId ? ['-C', plan.changeDirectory] : []),
    ...plan.attachmentPaths.map((path) => `--attachment=${path}`),
    ...launchArgs.map((argument) => argument === '--worktree' && worktreeName ? `--worktree=${worktreeName}` : argument),
    ...(plan.connectSessionId
      ? []
      : buildPermissionArgs(plan.permissionPreset, plan.cwd, plan.permissionCapabilities)),
    ...plan.secretArgs,
  ]
  return { args, freshSession, deterministicSessionId: worktreeLaunch ? null : deterministicSessionId, worktreeName }
}

export async function sessionWorktreeIn(profile: WorkspaceProfile | undefined, cwd: string | null): Promise<{ worktree: SessionWorktreeInfo | null; gitDir: string | null }> {
  if (!cwd || !profile || profile.wsl) return { worktree: null, gitDir: null }
  const base = await realPathNative(profile.path).catch(() => profile.path)
  const within = (mainRoot: string): boolean => isSameOrInside(mainRoot, base)
  const found = await inspectSessionWorktree(cwd, within)
  return found ? { worktree: { path: found.root, name: found.name, branch: found.branch }, gitDir: found.gitDir } : { worktree: null, gitDir: null }
}

export const FAN_OUT_MAX = 5

export const wslFanOutPastes = new WeakMap<PtySession, string>()

/**
 * Start the same task in several fresh sessions, each in its own worktree, one after another: the next one starts only
 * once the previous one has reported where it runs, because several `git worktree add` at once in one repository contend
 * for the same locks. If a session does not report in time the fan-out stops and says how many it started; it never
 * starts the next one blind. The prompt is not sent here: the renderer pastes it into each prompt box once the session is
 * ready, and the person presses Enter in each.
 */
export const pendingFanOutPastes = new WeakSet<PtySession>()

/** Slower than for a worktree on this computer: each read is a request to the distribution. */
export const WSL_WORKTREE_BRANCH_POLL_MS = 15_000

export const startedSessions = new WeakSet<PtySession>()
