/**
 * Preparing sessions for an update of the desktop application: what must be idle, what is put to sleep and saved.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { GIT_BUSY_MESSAGE } from './tool-tabs.js'
import { dialog } from 'electron'
import { isForkSessionId } from './copilot-rpc.js'
import { isValidSessionId } from './session-id.js'
import { isSideChatOtherCli } from './side-chat.js'
import {
  terminalCleanupPending,
  terminalUpdateBlocked,
} from './terminal-update.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import {
  meetingJournalTurns,
  sessionDialogMayBeOpen,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import {
  codexStartupUpdateAbort,
  copilotSessionStored,
  followUpConfirmations,
  meetingHub,
  meetingOutbox,
  meetingReviewers,
  persistConfig,
  tempReviewers,
  tieredReviews,
  writeProfileTabsIntoConfig,
  wsl,
} from './main.js'
import {
  closePromptWindow,
  configWritesBlocked,
  copilotMaintenance,
  desktopConfig,
  explicitQuitRequested,
  linuxReviews,
  mainWindow,
  migrationService,
  projectToolService,
  quitAfterCodexUpdate,
  quittingAllSessions,
  tabsState,
} from './main-variables.js'
import { pendingSessionCreations } from './main-session-spawn.js'
import { unloadSessionTab } from './main-session-close-queue.js'
import { settingsWindow } from './main-windows.js'
import {
  preparingUpdate,
  updatePreparationFailed,
} from './main-ipc-settings.js'
import {
  managedTabs,
  pendingForks,
  pendingProfileRestores,
  pendingRestarts,
  profilesWithSessionTabs,
  tabTransitionQueue,
} from './main-state.js'
import {
  automaticTurns,
  pendingAutomaticLaunches,
} from './main-automation.js'
import {
  knownReviewerSessionIds,
  reviewerTasks,
} from './main-reviewer-tasks.js'
import {
  codexStartupUpdate,
  codexUpdateState,
} from './main-session-start.js'
import {
  heldInput,
  promptDrafts,
} from './main-session-names.js'
import {
  desktopSendsStarting,
  desktopSendTurns,
  keepGoingLoops,
} from './main-desktop-sends.js'
import { sessionForTools } from './main-tool-windows.js'
import { otherCliSessionInFolder } from './main-other-cli.js'

export function assertSessionWorkIdle(action: string, owned?: Promise<unknown>): void {
  if (desktopConfig.profiles.some(profile => wsl.busy(profile.id))) throw new Error(GIT_BUSY_MESSAGE)
  if (quittingAllSessions || explicitQuitRequested || quitAfterCodexUpdate) throw new Error('The app is shutting down')
  if (meetingHub.views().some(meeting => meeting.stage !== 'closed')
    || meetingReviewers.list().some(group => group.stage !== 'ended')
    || tempReviewers.list().some(group => group.stage !== 'ended')
    || meetingJournalTurns.size || meetingOutbox.hasWork() || tieredReviews.hasActive() || linuxReviews?.slots().length || reviewerTasks.size) {
    throw new Error(`Finish meetings, chats and reviews before ${action}.`)
  }
  if ([...tabTransitionQueue.values()].some(entry => entry !== owned) || pendingSessionCreations
    || pendingProfileRestores.size || pendingRestarts.size || pendingForks.size || pendingAutomaticLaunches.size
    || automaticTurns.size || desktopSendTurns.size || desktopSendsStarting.size) {
    throw new Error(`Finish session changes and automatic tasks before ${action}.`)
  }
}
export function assertUpdateReady(owned?: Promise<unknown>): void {
  assertSessionWorkIdle('updating Desktop', owned)
  if (preparingUpdate && updatePreparationFailed) throw new Error('The updater failed while preparing installation')
  if (migrationService?.exclusive || copilotMaintenance.status === 'running' || codexUpdateState.status === 'updating'
    || (closePromptWindow && !closePromptWindow.isDestroyed())) {
    throw new Error('Finish maintenance, migrations and close prompts before updating Desktop.')
  }
}


export function assertUpdateIdle(): void {
  assertUpdateReady()
  if (projectToolService?.hasActiveTerminals()) throw new Error(terminalUpdateBlocked)
  if ([...managedTabs.values()].some(({ session }) => !['completed', 'crashed', 'dormant'].includes(session.status))) {
    throw new Error('A CLI session is still running. Try the update again.')
  }
}

function updateSleepTargets(owned?: Promise<unknown>) {
  assertUpdateReady(owned)
  const targets = []
  for (const [id, { session }] of managedTabs) {
    if (['completed', 'crashed', 'dormant'].includes(session.status)) continue
    const tab = tabsState.tabs.find(candidate => candidate.id === id)
    const sessionId = session.lastSessionId
    if (tab?.tempReviewer || tab?.reviewer || (sessionId && knownReviewerSessionIds.has(sessionId))) {
      throw new Error('Finish the review and dismiss its reviewer sessions before updating Desktop.')
    }
    if (!tab || !['running', 'approval-needed'].includes(session.status) || tab.status !== session.status
      || !session.acceptsInput || session.sessionBindingPending || tab.lastSessionId !== sessionId) {
      throw new Error('A session is starting, stopping or switching conversations. Wait for it to finish and try the update again.')
    }
    if (configWritesBlocked || (!tab.remote && (!tab.browserProfileId || !profilesWithSessionTabs.has(tab.workspaceProfileId)
      || !desktopConfig.profiles.some(profile => profile.id === tab.workspaceProfileId)))) {
      throw new Error('Session tabs cannot be saved. Check your workspace settings and try the update again.')
    }
    // A delivery binding is unnecessary for sleep, but a retained conversation's idle signal
    // may describe another prompt. Only a saved, clearly idle local Copilot tab can skip consent.
    const draft = promptDrafts.get(id)
    const quiet = Boolean(!tab.wslDistro && !tab.remote && !tab.sideChat && !tab.cli && !tab.withholdAutoStart
      && sessionId && isForkSessionId(sessionId) && session.sessionBindingReady && session.status === 'running' && session.activity === 'idle'
      && draft?.empty && !draft.beforeFirstEnter && draft.quiet(Date.now(), 5_000) && !sessionDialogMayBeOpen(id)
      && Date.now() - (sessionLastOutputAt.get(id) ?? 0) >= 5_000
      && !heldInput.has(id) && !keepGoingLoops.get(id)?.active)
    targets.push({
      id, session, sessionId, profileId: tab.workspaceProfileId, browserProfileId: tab.browserProfileId,
      cli: tab.cli, title: tab.title, remote: tab.remote, sideChat: tab.sideChat, sideParentTabId: tab.sideParentTabId,
      sideForkSourceId: tab.sideForkSourceId, quiet, holdSideChat: false,
    })
  }
  // A remote connection cannot be restored. Leave it alone if any local sleep fails.
  return targets.sort((a, b) => Number(a.remote) - Number(b.remote))
}

export type UpdateSleepTarget = ReturnType<typeof updateSleepTargets>[number]

/** A new CLI can announce its first ID even in stop(). Never follow a switch to a different conversation. */
function reconcileUpdateId(target: UpdateSleepTarget, sessionId: string | null): void {
  if (target.sessionId === sessionId) return
  if (target.sessionId !== null || !sessionId || !isValidSessionId(sessionId) || knownReviewerSessionIds.has(sessionId)
    || tabsState.tabs.some(tab => tab.id !== target.id && tab.lastSessionId === sessionId)) {
    throw new Error('The session conversation changed. Review your tabs and try the update again.')
  }
  target.sessionId = sessionId
}

/** Never auto-launch a restricted fork that needs a new source or has no usable fork ID. */
async function holdUpdateSideChat(target: UpdateSleepTarget): Promise<boolean> {
  const { cli, sessionId, sideForkSourceId } = target
  if (!target.sideChat || !cli) return false
  const cwd = target.session.closeSummaryLaunch?.cwd
  if (!sessionId || !cwd || !isSideChatOtherCli(cli)) return true
  try {
    if (await otherCliSessionInFolder(cli, sessionId, cwd, 'this side chat')) return false
    if (cli === 'codex') return true
    // An unused Claude side chat can be started empty or forked again under its preallocated ID.
    return !!sideForkSourceId && !await otherCliSessionInFolder(cli, sideForkSourceId, cwd, 'its source session')
  } catch { return true }
}

function verifyUpdateTabSaved(target: UpdateSleepTarget): void {
  if (target.remote) return
  const profile = desktopConfig.profiles.find(candidate => candidate.id === target.profileId)
  const saved = profile?.tabs.find(candidate => candidate.browserProfileId === target.browserProfileId)
  if (configWritesBlocked || !saved || saved.lastSessionId !== target.sessionId
    || saved.cli !== target.cli || saved.sideChat !== target.sideChat) {
    throw new Error('Could not save sleeping sessions.')
  }
}

export async function prepareUpdateSessions(slept: string[], disconnected: string[], terminalClosed: () => void): Promise<boolean> {
  const pending = updateSleepTargets()
  let terminals = projectToolService?.terminalsForUpdate((profile, owner) => sessionForTools(profile, owner)?.title)
  const shellCount = terminals?.count ?? 0
  const powerShell = shellCount > 0 && (terminals?.mode === 'powershell' || terminals?.mode === 'mixed')
  const wslShell = terminals?.mode === 'wsl' || terminals?.mode === 'mixed'
  let expired = false
  function check(owned?: Promise<unknown>): void {
    if (expired) throw new Error('Update preparation expired.')
    if (terminals) terminals.check()
    else if (projectToolService?.hasActiveTerminals()) throw new Error(terminalUpdateBlocked)
    const live = updateSleepTargets(owned)
    if (live.length !== pending.length || live.some((tab, index) => {
      const expected = pending[index]!
      if (tab.id !== expected.id || tab.session !== expected.session || tab.browserProfileId !== expected.browserProfileId
        || tab.profileId !== expected.profileId || tab.cli !== expected.cli || tab.remote !== expected.remote
        || tab.sideChat !== expected.sideChat || tab.sideParentTabId !== expected.sideParentTabId
        || tab.sideForkSourceId !== expected.sideForkSourceId || (expected.quiet && !tab.quiet)) return true
      reconcileUpdateId(expected, tab.sessionId)
      return false
    })) throw new Error('Session activity changed. Review your tabs and try the update again.')
  }
  for (const tab of pending) {
    if (tab.quiet) tab.quiet = await copilotSessionStored(tab.sessionId!)
    // A WSL tab never starts by itself after the update, and its conversation is not in a store on this computer.
    const wslTab = desktopConfig.profiles.some(profile => profile.id === tab.profileId && profile.wsl)
    if (tab.sideChat && tab.cli && !wslTab) tab.holdSideChat = await holdUpdateSideChat(tab)
    check()
  }
  if (terminals && shellCount) {
    await terminals.verify()
    check()
  }
  if (shellCount || pending.some(tab => !tab.quiet)) {
    const parent = [settingsWindow, mainWindow].find(window => window && !window.isDestroyed())
    const local = pending.some(tab => !tab.remote)
    const action = powerShell ? 'Stop terminals and update' : shellCount ? 'Close idle terminals and update'
      : local ? 'Sleep sessions and update' : 'Disconnect and update'
    const confirmation: Electron.MessageBoxOptions = {
      type: 'warning', buttons: ['Cancel', action], defaultId: 0, cancelId: 0,
      message: terminals?.mode === 'mixed' ? `Stop ${shellCount} PowerShell and WSL terminals and update Desktop?`
        : shellCount ? `${powerShell ? 'Stop' : 'Close'} ${shellCount} ${powerShell ? 'PowerShell' : wslShell ? 'idle WSL' : 'idle'} terminal${shellCount === 1 ? '' : 's'} and update Desktop?`
        : local ? 'Put running sessions to sleep and update Desktop?' : 'Disconnect remote sessions and update Desktop?',
      detail: [
        shellCount && 'This includes hidden tabs and split panes across all workspaces.',
        powerShell && 'PowerShell commands may be interrupted. Programs started from these terminals may keep running.',
        wslShell && 'Desktop will close only verified idle WSL Bash shells. Closing a terminal can interrupt work. Detached Linux programs may keep running.',
        shellCount && 'New input cancels the update. You will lose unsent input, split layouts, shell state and unsaved command history. Connect starts a fresh shell in each saved tab.',
        shellCount && local && 'Running local sessions will go to sleep.',
        pending.length > 0 && 'Updating interrupts work and discards unsent input.',
        local && 'Desktop keeps local tabs and saved conversations across all workspaces. If Desktop cannot identify a saved conversation, the tab will start fresh. Check your CLI history for missing conversations.',
        pending.some(tab => tab.holdSideChat) && 'Some side chats will stay asleep. You may need to fork them again.',
        pending.some(tab => tab.remote) && 'Remote tabs will disconnect and will not reopen after the update.',
        terminals?.labels.join('\n'),
      ].filter(Boolean).join('\n\n'),
    }
    const answer = parent ? await dialog.showMessageBox(parent, confirmation) : await dialog.showMessageBox(confirmation)
    if (answer.response !== 1) return false
    check()
  }
  followUpConfirmations.clearAll()
  if (codexUpdateState.status === 'checking') {
    codexStartupUpdateAbort.abort()
    await codexStartupUpdate
    check()
  }
  if (!pending.length && !shellCount) return true
  try {
    // Detect an unwritable or incomplete profile before interrupting the first session.
    await withShutdownDeadline(persistConfig(() => {
      check()
      writeProfileTabsIntoConfig()
      pending.forEach(verifyUpdateTabSaved)
    }))
    // Session unload also releases its tools. Close only the exact consented
    // batch before the first unload, then require zero active terminals.
    if (terminals && shellCount) {
      check()
      await terminals.verify()
      check()
      const cleanup = terminals.close(terminalClosed)
      terminals = undefined
      try { await withShutdownDeadline(cleanup) }
      catch (cause) { throw new Error(terminalCleanupPending, { cause }) }
      check()
    }
    // Give each process its own bounded cleanup time, even in a workspace with many tabs.
    while (pending.length) {
      check()
      const target = pending[0]!
      await withShutdownDeadline((async () => {
        await unloadSessionTab(target.id, { check, target })
        const tab = tabsState.tabs.find(candidate => candidate.id === target.id)
        if (!tab || tab.status !== (target.remote ? 'completed' : 'dormant') || managedTabs.has(target.id)) {
          throw new Error('A CLI session did not stop.')
        }
        if (target.remote) disconnected.push(target.title)
        else slept.push(target.title)
        pending.shift()
        check()
        if (target.remote) return
        reconcileUpdateId(target, tab.lastSessionId)
        // persistProfileTabs and the queue tail absorb write failures. Await the actual write here.
        await persistConfig(writeProfileTabsIntoConfig)
        check()
        verifyUpdateTabSaved(target)
      })())
    }
  } finally { expired = true }
  return true
}
