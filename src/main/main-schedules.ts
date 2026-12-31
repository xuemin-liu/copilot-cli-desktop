/**
 * Project schedules and the recipients of scheduled sends.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { disabledCliReason } from './session-cli.js'
import {
  parseScheduleScope,
  SCHEDULE_LATE_MS,
  ScheduleRejected,
  type WorkflowSchedules,
} from './workflow-schedules.js'
import { createHash } from 'node:crypto'
import { wslPromptRelays } from './wsl-desktop-send.js'
import { fullCommit } from './wsl-review-repo.js'
import {
  localFolder,
  wslKey,
} from './wsl-location.js'
import {
  LaunchBlocked,
  type ProjectSchedule,
  scheduledArgs,
  scheduleSessionIds,
} from './project-schedules.js'
import {
  scheduledProfile,
  schedulePermissions,
} from './project-schedule-policy.js'
import { WorkflowTaskLimitError } from './workflow-store.js'
import { realpathSync } from 'node:fs'
import { spawnNodePty } from './node-pty-backend.js'
import type { PtySession } from './pty-session.js'
import { claudeProjectTrusted } from './agent-cli.js'
import {
  AUTO_CLI,
  CLI_CHOICES,
  type CliChoice,
  cliChoiceLabel,
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import {
  autoChoiceText,
  autoRefusals,
} from './auto-cli.js'
import { isValidSessionId } from './session-id.js'
import type { PromptDraft } from './session-name-sync.js'
import type {
  DesktopSessionTab,
  WorkspaceProfile,
} from './types.js'
import { regularTabCount } from './session-tab-machine.js'
import type { DesktopSendAvailability } from './types.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import { checkUnattendedCli } from './main-automation.js'
import { rankUnattendedClis } from './main-auto-cli.js'
import { COPILOT_MAINTENANCE_BLOCKS_SESSIONS } from './main-settings-windows.js'
import {
  taskWarnings,
  wsl,
} from './main.js'
import {
  desktopConfig,
  migrationService,
  projectSchedules,
  tabsState,
} from './main-variables.js'
import {
  deliveryViews,
  workflows,
} from './main-workflow-stores.js'
import { startWslTab } from './main-session-spawn.js'
import { failProjectSchedules } from './main-send-timer.js'
import { copilotBeingReplaced } from './main-copilot-cli.js'
import {
  managedTabs,
  sessionOutputSequences,
  shuttingDown,
} from './main-state.js'
import { taskContext } from './main-automation.js'
import { linuxTabProfile } from './main-followups.js'
import {
  createSessionTab,
  holdStartingWorkspace,
} from './main-session-start.js'
import {
  heldInput,
  inputTransitionPending,
  promptDrafts,
} from './main-session-names.js'
import {
  desktopSendSnapshot,
  desktopSendsStarting,
  desktopSendTurns,
  promptRelay,
  recipientTabs,
  scheduleSetupRefusal,
  unconfirmedWslInput,
  wslPromptRecovery,
} from './main-desktop-sends.js'

export const scheduledTabs = new WeakMap<PtySession, string>()

/** For Auto the snapshot covers the settings of every CLI, and `profile` is the project's own: a launch asks again for the CLI it took. */
export function projectTarget(id: string, cli: CliChoice) {
  const original = desktopConfig.profiles.find(p => p.id === id && !p.general)
  if (!original || !CLI_CHOICES.includes(cli)) throw new LaunchBlocked('Select an existing project and CLI.')
  const profile = cli === AUTO_CLI ? original : scheduledProfile(original, cli)
  const settingsOf = (one: SessionCli) => {
    const { permissionPreset, launch, otherCli } = scheduledProfile(original, one)
    return one === 'copilot' ? [permissionPreset, launch, desktopConfig.provider] : otherCli?.[one]
  }
  const settings = cli === AUTO_CLI ? SESSION_CLIS.map(one => [one, settingsOf(one)]) : settingsOf(cli)
  const folder = profile.wsl ? [wslKey(profile.wsl),profile.wsl.name] : realpathSync.native(localFolder(profile))
  const snapshot = createHash('sha256').update(JSON.stringify([profile.id, profile.path, folder, cli, settings])).digest('hex')
  return { profile, snapshot, permissions: schedulePermissions(original, cli) }
}

export function previousRunBusy(row: ProjectSchedule): boolean {
  const known = scheduleSessionIds(row)
  return tabsState.tabs.some(tab => {
    // The last run of an Auto schedule can have used any CLI.
    if (tab.workspaceProfileId !== row.projectId || (row.cli !== AUTO_CLI && (tab.cli ?? 'copilot') !== row.cli)) return false
    if (tab.status === 'completed' || tab.status === 'crashed' || tab.status === 'dormant') return false
    const session = managedTabs.get(tab.id)?.session
    if ((!session || scheduledTabs.get(session) !== row.id) && !known.includes(tab.lastSessionId ?? '') && tab.title !== scheduleTitle(row)) return false
    return tab.status !== 'running' || (session?.activity ?? session?.screenActivity) !== 'idle'
  })
}

/** The CLI an Auto schedule runs now. One that cannot start here by itself is passed over. */
async function scheduledCli(project: WorkspaceProfile, chose: (choice: string) => void): Promise<SessionCli> {
  const { ranks, reason, refused } = await rankUnattendedClis(project, cli => scheduledProfile(project, cli)).catch(() => {
    throw new LaunchBlocked('Open the WSL distribution and check its CLIs.')
  })
  for (const rank of ranks) {
    try {
      if (!project.wsl) await checkUnattendedCli(scheduledProfile(project, rank.cli), rank.cli, false)
      if (!project.wsl && rank.cli === 'copilot' && copilotBeingReplaced) throw new Error(COPILOT_MAINTENANCE_BLOCKS_SESSIONS)
    } catch (error) {
      refused.push({ cli: rank.cli, why: error instanceof Error ? error.message : 'Unavailable' })
      continue
    }
    chose(autoChoiceText(rank, reason(rank)))
    return rank.cli
  }
  throw new LaunchBlocked('Auto found no CLI that can start here. ' + autoRefusals(refused))
}

function scheduleTitle(row: ProjectSchedule): string {
  return 'Scheduled · ' + cliChoiceLabel(row.cli) + ' · ' + row.id.slice(0, 8)
}

export async function launchProjectSchedule(row: ProjectSchedule, occurrence: string, current: () => boolean, chose: (choice: string) => void): Promise<string | null> {
  const { projectId } = row
  const unchanged = () => {
    if (projectTarget(projectId, row.cli).snapshot !== row.snapshot) throw new LaunchBlocked('Project folder or settings changed. Recreate this schedule.')
  }
  if (row.cli === AUTO_CLI) {
    unchanged()
    if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new LaunchBlocked('Tab limit reached. Close a session before retrying.')
  }
  const cli = row.cli === AUTO_CLI ? await scheduledCli(projectTarget(projectId, AUTO_CLI).profile, chose) : row.cli
  const { profile } = projectTarget(projectId, cli)
  const authorized = () => {
    if (desktopConfig.disabledClis.includes(cli)) throw new LaunchBlocked(disabledCliReason(cli))
    if (!current() || shuttingDown() || migrationService?.exclusive || (cli === 'copilot' && copilotBeingReplaced))
      throw new LaunchBlocked('Automatic work stopped.')
    unchanged()
    return true
  }
  authorized()
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new LaunchBlocked('Tab limit reached. Close a session before retrying.')
  if (profile.wsl) {
    const release = holdStartingWorkspace(projectId)
    try {
      const client = wsl.forProfile(projectId)
      const pin = await client.call({ op: 'code-pin' }).catch(() => null)
      if (!pin || !fullCommit(pin.head) || !/^[a-f0-9]{64}$/.test(pin.identity))
        throw new LaunchBlocked('Open the WSL distribution and check Linux Git and project trust.')
      let session: PtySession | undefined
      let scheduleTab=''
      let consumed = false
      const title = scheduleTitle(row)
      await startWslTab(profile, {
        cli, title, launch: profile.launch, preset: profile.permissionPreset, resumeMode:'new', id:null,
        ...(cli === 'copilot' ? {} : { config: profile.otherCli?.[cli] }),
      }, false, undefined, undefined, undefined, (id, created) => {
        session = created
        scheduledTabs.set(created,row.id)
        scheduleTab=id
      }, undefined, {
        action: 'schedule', authorized,
        async guard(root) {
          const live = await client.call({ op:'code-pin' })
          if (root !== profile.wsl?.root || live.identity !== pin.identity || live.head !== pin.head)
            throw new LaunchBlocked('Linux checkout changed. Check the project before retrying.')
        },
        initialArgs(file) {
          authorized()
          if (consumed || Date.now()-row.history[0]!.at > SCHEDULE_LATE_MS) throw new LaunchBlocked('Launch cancelled or too late.')
          consumed = true
          return scheduledArgs(cli,occurrence,row.text,file)
        },
      })
      if (!consumed) throw new LaunchBlocked('Check the Linux CLI and project settings before retrying.')
      const tab=tabsState.tabs.find(t=>t.id===scheduleTab)
      if (cli==='copilot' && tab?.lastSessionId && session && linuxTabProfile(tab,session)) {
        const store=workflows()
        // The prompt is already running. A tracking failure must not offer to launch it again.
        try {
          if (store && !store.active(tab.lastSessionId)) store.submitted(tab.lastSessionId,projectId,row.text,{...taskContext(tab),origin:'automation'})
        } catch (error) {
          taskWarnings.warn(tab, error instanceof WorkflowTaskLimitError ? 'capacity' : 'save')
        }
      }
      return session?.lastSessionId ?? null
    } finally {
      release()
    }
  }
  if (cli === 'claude' && !await claudeProjectTrusted([profile.path])) throw new LaunchBlocked('Open Claude Code and review folder trust first.')
  let launched: PtySession | undefined
  let consumed = false
  const scheduledSpawn: typeof spawnNodePty = (file, args, options) => spawnNodePty(file, args, options, () => {
    // Last synchronous check, after store discovery, native imports and worktree handling.
    if (consumed) throw new LaunchBlocked('Launch cancelled.')
    authorized()
    if (Date.now() - row.history[0]!.at > SCHEDULE_LATE_MS) throw new LaunchBlocked('Launch took too long. Check the session before retrying.')
    consumed = true
    return scheduledArgs(cli, occurrence, row.text, file)
  })
  await createSessionTab(profile, 'new', null, [], null, scheduleTitle(row), {
    ...(cli === 'copilot' ? {} : { cli }), scheduledSpawn, authorizeAutomatic: authorized,
  }, null, null, (_id, session) => {
    launched = session
    scheduledTabs.set(session, row.id)
  })
  return launched?.lastSessionId ?? null
}

export function tickProjectSchedules(): void {
  if (!shuttingDown() && !migrationService?.exclusive) void projectSchedules?.tick().catch(failProjectSchedules)
}

export function removeProjectSchedules(projectId: string): void {
  try {
    for (const row of projectSchedules?.list() ?? []) {
      if (row.projectId === projectId) projectSchedules?.action(row.id, 'delete')
    }
  } catch { failProjectSchedules() }
}

export const KEEP_GOING_TAB = /^[A-Za-z0-9_-]{1,128}$/

export function editableSchedule(tabId: string, id: unknown): string {
  if (typeof id !== 'string' || !isValidSessionId(id)) throw new ScheduleRejected('Invalid schedule')
  if (desktopSendsStarting.has(tabId) || desktopSendTurns.has(tabId)
    || deliveryViews().some(d => parseScheduleScope(d.scope)?.scheduleId === id && !['answered', 'cancelled'].includes(d.state)))
    throw new ScheduleRejected('Finish the pending prompt before editing.')
  return id
}

/**
 * For Send now on a prompt held because its session could not take it: the session as it is now, verified, and how it
 * differs from the one the schedule was made for (null when it does not). One that cannot take it says why.
 */
export function heldRecipientRefusal(sessionId: string, availability?: Record<string, DesktopSendAvailability>): { tab: DesktopSessionTab; reason: null } | { reason: string } {
  const tabs = recipientTabs(sessionId)
  if (tabs.length !== 1) return { reason: tabs.length ? 'Its conversation is open in more than one tab. Close the others first.' : 'Open its conversation first, then use Send now.' }
  const tab = tabs[0]!
  const reason = availability?.[tab.id] ? availability[tab.id]!.schedule : scheduleSetupRefusal(tab.id)
  return reason ? { reason } : { tab, reason: null }
}

export function heldRecipient(store: WorkflowSchedules, scheduleId: string): { snapshot: string; change: string | null; tabId: string } {
  const schedule = store.get(scheduleId)
  if (!schedule) throw new Error('This schedule no longer exists.')
  const recipient = heldRecipientRefusal(schedule.sessionId)
  if (recipient.reason !== null) throw new Error(recipient.reason)
  const { tab } = recipient, tabId = tab.id
  const snapshot = desktopSendSnapshot(tabId)
  if (!snapshot) throw new Error('The desktop has not verified this conversation yet. Try again in a moment.')
  if (snapshot === schedule.snapshot) return { snapshot, change: null, tabId }
  // `snapshot` is a digest of the conversation, folder, CLI version and permissions: the confirmation token.
  const relay = promptRelay(tab)
  const permissions = [tab.sessionPermissionPreset ?? 'default permissions', relay?.status?.mode ?? tab.sessionPermissionMode].filter(Boolean).join(', ')
  return { snapshot, tabId, change: `Folder ${relay?.target.root ?? managedTabs.get(tabId)?.session.sessionCwd ?? 'unknown'} · Copilot CLI ${tab.cliVersion ?? 'unknown'} · ${permissions}` }
}

/** Confirmation applies only to the input, process and conversation the person checked. */
export function receiptToken(id: string, tabId: string, snapshot: string): string | null {
  const draft = promptDrafts.get(tabId)
  const pending = draft && wslPromptRecovery.get(draft)
  if (!pending || !draft) return null
  return createHash('sha256').update(JSON.stringify([id, tabId, snapshot, draft.revision,
    sessionOutputSequences.get(tabId), pending.relay.status?.offset, pending.waitingSince])).digest('hex')
}
export function confirmWslInput(draft: PromptDraft): void {
  wslPromptRecovery.delete(draft)
  if (!draft.empty) draft.confirmEmptyInput()
  draft.conversationIdentified()
  draft.commandOpensNoDialog()
}
export function receiptConfirmation(id: string, { tabId, snapshot }: { tabId: string; snapshot: string }) {
  const draft = promptDrafts.get(tabId)
  const pending = draft && wslPromptRecovery.get(draft)
  if (!pending || !draft || !unconfirmedWslInput(tabId, draft, pending)) return null
  const session = managedTabs.get(tabId)?.session
  const status = pending.relay.status
  if (!session || pending.relay !== wslPromptRelays.get(session) || !status?.idle || pending.deliveryId
    || pending.revision !== draft.revision || !draft.quiet() || draft.approvalPending
    || draft.explicitResumePending || sessionDialogMayBeOpen(tabId) || heldInput.has(tabId)
    || inputTransitionPending(tabId) || pending.relay.meeting || desktopSendTurns.has(tabId)) {
    throw new Error('Wait for an empty Copilot prompt and try Send now again.')
  }
  const token = receiptToken(id, tabId, snapshot)!
  return { token, session, draft }
}
