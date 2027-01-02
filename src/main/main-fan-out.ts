/**
 * Fan-out: starting several sessions at once on Windows and in WSL, and refreshing worktree branches.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { randomUUID } from 'node:crypto'
import {
  readWslLocation,
  wslKey,
} from './wsl-location.js'
import type { IpcMainInvokeEvent } from 'electron'
import { runWslFanOut } from './wsl-fan-out.js'
import type { WslFanOutRequest } from './types.js'
import type { PtySession } from './pty-session.js'
import { isForkSessionId } from './copilot-rpc.js'
import { readWorktreeBranch } from './git-discovery.js'
import type { FanOutResult } from './types.js'
import { fanOutAvailableSlots } from './session-tab-machine.js'
import type { WorkspaceProfile } from './types.js'
import { coWorkTabFolder } from './main-meeting-delivery.js'
import { gitViewShown } from './main-tool-windows.js'
import { persistProfileTabs } from './main-window-tray.js'
import { assertMainWindowSender } from './main-file-tabs.js'
import {
  managedTabs,
  sessionCwdGenerations,
  sessionWorktreeGitDirs,
  shuttingDown,
} from './main-state.js'
import { linkTaskContext } from './main-automation.js'
import { syncTabState } from './main-session-windows.js'
import {
  FAN_OUT_MAX,
  pendingFanOutPastes,
  sessionWorktreeIn,
  wslFanOutPastes,
} from './main-session-launch.js'
import {
  assertSavedTabCapacity,
  confirmWslWorktree,
  createSessionTab,
  holdStartingWorkspace,
  wslTabWorktrees,
} from './main-session-start.js'
import {
  broadcastState,
  FAN_OUT_WAIT_MS,
  meetingHub,
  wsl,
} from './main.js'
import {
  copilotCapabilities,
  desktopConfig,
  gitService,
  multipleDocuments,
  setTabsState,
  tabsState,
} from './main-variables.js'
import {
  pendingSessionCreations,
  setPendingSessionCreations,
  wslWorktreeSession,
} from './main-session-spawn.js'

/** The folder a session reports is data the CLI wrote: it is shown as a worktree only after the filesystem checks in
 * `inspectSessionWorktree` pass and the repository it belongs to lies inside the workspace folder. */
export async function applySessionCwd(id: string, session: PtySession, cwd: string | null, generation: number): Promise<void> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === id)
  const profile = tab ? desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId) : undefined
  const { worktree, gitDir } = await sessionWorktreeIn(profile, cwd)
  // A newer cwd event (or a log reset) for this tab has been applied meanwhile: this result is stale, and none of it,
  // the polling directory included, may take effect.
  if (managedTabs.get(id)?.session !== session || sessionCwdGenerations.get(id) !== generation) return
  if (gitDir) sessionWorktreeGitDirs.set(id, gitDir)
  else sessionWorktreeGitDirs.delete(id)
  setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id ? { ...candidate, sessionCwd: cwd, worktree } : candidate) })
  meetingHub.setPartyFolder(id, cwd ?? coWorkTabFolder(id))
  linkTaskContext(id)
  syncTabState()
  broadcastState()
  if (profile) gitService?.requestRefresh(profile.id)
}

let fanOutRunning = false
export let activeWslFanOut: { runId: string; stopped: boolean } | null = null

async function fanOutWslSessions(event: IpcMainInvokeEvent, profile: WorkspaceProfile, label: string, count: number, request: WslFanOutRequest) {
  const target = readWslLocation(request?.target)
  if (!target || !profile.wsl || target.name !== profile.wsl.name || wslKey(target) !== wslKey(profile.wsl) || !isForkSessionId(request.runId)) {
    throw new Error('This WSL workspace changed. Open Fan out again.')
  }
  assertMainWindowSender(event)
  assertSavedTabCapacity(profile.id, count)
  const run = { runId: request.runId, stopped: false }
  const group = randomUUID()
  const release = holdStartingWorkspace(profile.id)
  activeWslFanOut = run
  setPendingSessionCreations(pendingSessionCreations + 1)
  const check = () => {
    requireEnabledCli()
    if (run.stopped) throw new Error('Stopped at your request.')
    assertMainWindowSender(event)
    if (shuttingDown()) throw new Error('The app is shutting down or updating.')
    const current = desktopConfig.profiles.find(item => item.id === profile.id)?.wsl
    if (!current || current.name !== target.name || wslKey(current) !== wslKey(target)) throw new Error('The WSL workspace changed.')
  }
  try {
    check()
    const base = await wsl.forProfile(profile.id).call({ op: 'fan-out-base', session: {
      cli: 'copilot', title: null, id: null, resumeMode: 'new', preset: profile.permissionPreset, launch: { ...profile.launch, worktree: false },
    } })
    return await runWslFanOut(base, label, count, {
      check,
      inspect: name => wsl.forProfile(profile.id).call({ op: 'fan-out-inspect', name }),
      async launch(index, name, start, made) {
        const title = `${profile.name.slice(0, 100)} ${index}/${count}`
        let created: { id: string; session: PtySession } | undefined
        await wslWorktreeSession(profile, title, { purpose: 'session', name, start }, {
          check, derive: current => current, made,
          options: worktree => {
            if (worktree.branch !== name) throw new Error('The new worktree changed branches.')
            return { wslFanOut: true, userInteractive: true }
          },
          onCreated(id, session) {
            created = { id, session }
            wslFanOutPastes.set(session, run.runId)
            setTabsState({ ...tabsState, tabs: tabsState.tabs.map(tab => tab.id === id
              ? { ...tab, fanOutLabel: label, fanOutGroupId: group } : tab) })
          },
        })
        // Registration precedes PTY startup and can be rolled back. Never target a replacement process.
        if (!created || managedTabs.get(created.id)?.session !== created.session || !created.session.acceptsInput
          || !tabsState.tabs.some(tab => tab.id === created?.id && tab.status !== 'crashed' && tab.status !== 'completed')) {
          throw new Error(`Session ${index} ended during launch. Its worktree was kept.`)
        }
        return created.id
      },
    })
  } finally {
    activeWslFanOut = null
    setPendingSessionCreations(pendingSessionCreations - 1)
    release()
  }
}

export async function fanOutSessions(event: IpcMainInvokeEvent, profile: WorkspaceProfile, label: string, count: number, request?: WslFanOutRequest): Promise<FanOutResult> {
  requireEnabledCli()
  if (fanOutRunning) throw new Error('A fan-out is already starting sessions; wait for it to finish')
  if (!Number.isInteger(count) || count < 2 || count > FAN_OUT_MAX) throw new Error(`Fan out into 2 to ${FAN_OUT_MAX} sessions`)
  const availableSlots = fanOutAvailableSlots(tabsState, desktopConfig.maxSessionTabs)
  if (availableSlots < count) throw new Error(`Only ${availableSlots} more session tabs can be open`)
  if (!!profile.wsl !== !!request) throw new Error('Workspace changed. Open Fan out again.')
  if (!profile.wsl && !copilotCapabilities.supportedOptions.includes('--worktree')) throw new Error('This Copilot CLI version does not support worktrees, which a fan-out needs; update it from Settings')
  fanOutRunning = true
  if (request) {
    try { return await fanOutWslSessions(event, profile, label, count, request) }
    finally { fanOutRunning = false }
  }
  const tabIds: string[] = []
  const comparisonGroup=randomUUID()
  let stopped: string | null = null
  try {
    for (let index = 1; index <= count; index += 1) {
      // A fresh session in its own worktree, whatever the profile's own launch setting says. Another tab can be created
      // while this one is being prepared, so the id comes from the creation itself, never from a before/after diff.
      let createdId: string | null = null
      await createSessionTab({ ...profile, launch: { ...profile.launch, worktree: true } }, 'new', null, [], null, `${profile.name} ${index}/${count}`, { userInteractive: true }, null, null, (tabId) => { createdId = tabId })
      const created = createdId === null ? undefined : tabsState.tabs.find((tab) => tab.id === createdId)
      if (!created) { stopped = 'The session tab could not be found after it started.'; break }
      tabIds.push(created.id)
      const session = managedTabs.get(created.id)?.session
      if (session && multipleDocuments) pendingFanOutPastes.add(session)
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map((tab) => tab.id === created.id ? { ...tab, fanOutLabel: label,fanOutGroupId:comparisonGroup } : tab) })
      syncTabState()
      broadcastState()
      const deadline = Date.now() + FAN_OUT_WAIT_MS
      let reported = false
      while (Date.now() < deadline) {
        const current = tabsState.tabs.find((tab) => tab.id === created.id)
        if (!current || current.status === 'crashed' || current.status === 'completed') { stopped = `Session ${index} of ${count} ended before it reported where it runs.`; break }
        if (current.sessionCwd) { reported = true; break }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      if (stopped) break
      if (!reported) { stopped = `Session ${index} of ${count} did not report where it runs within ${Math.round(FAN_OUT_WAIT_MS / 1000)} seconds, so no more were started.`; break }
    }
  } catch (error) {
    stopped = `${error instanceof Error ? error.message : String(error)} (${tabIds.length} of ${count} started).`
  } finally {
    fanOutRunning = false
  }
  return { tabIds, requested: count, stopped, label }
}

/** The chip names the branch the worktree has checked out now, not the one it had when the session started: a switch or
 * rename inside the worktree changes its HEAD file, which is read again here, without git, for every worktree tab. */
export async function refreshWorktreeBranches(): Promise<void> {
  let changed = false
  for (const [id, gitDir] of [...sessionWorktreeGitDirs]) {
    const tab = tabsState.tabs.find((candidate) => candidate.id === id)
    if (!tab?.worktree || !managedTabs.has(id)) { sessionWorktreeGitDirs.delete(id); continue }
    const branch = await readWorktreeBranch(gitDir)
    const current = tabsState.tabs.find((candidate) => candidate.id === id)
    if (!current?.worktree || current.worktree.branch === branch || sessionWorktreeGitDirs.get(id) !== gitDir) continue
    setTabsState({ ...tabsState, tabs: tabsState.tabs.map((candidate) => candidate.id === id && candidate.worktree ? { ...candidate, worktree: { ...candidate.worktree, branch } } : candidate) })
    changed = true
  }
  if (changed) { syncTabState(); broadcastState() }
}

let readingWslBranches = false
/**
 * The same for a WSL tab in a worktree, where the HEAD file is in Linux: the workspace's worker reads it, with no Git
 * run, once per worktree whatever the number of tabs. Only while a window is on screen and for sessions that are
 * running, so a hidden app does not keep a distribution awake, and one round at a time. A read that fails keeps the
 * label; an answer that the folder is no worktree any more keeps it too, and the tab stops counting as confirmed.
 */
export async function refreshWslWorktreeBranches(): Promise<void> {
  if (readingWslBranches || shuttingDown() || !wslTabWorktrees.size || !gitViewShown()) return
  readingWslBranches = true
  try {
    const asked = new Map<string, { profileId: string; root: string }>()
    for (const [tabId, entry] of wslTabWorktrees) {
      const status = tabsState.tabs.find(candidate => candidate.id === tabId)?.status
      if (managedTabs.has(tabId) && (status === 'running' || status === 'approval-needed')) asked.set(entry.profileId + '\0' + entry.root, entry)
    }
    let changed = false
    for (const { profileId, root } of asked.values()) {
      const profile = desktopConfig.profiles.find(candidate => candidate.id === profileId)
      if (!profile?.wsl || shuttingDown()) continue
      const client = wsl.existing(profileId)
      if (!client) continue
      const found = await confirmWslWorktree(profile, root, undefined, client).catch(() => null)
      if (!found) continue
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map(candidate => {
        const shown = candidate.wslWorktree
        if (candidate.workspaceProfileId !== profileId || shown?.path !== root || (shown.branch === found.branch && shown.name === found.name)) return candidate
        changed = true
        return { ...candidate, wslWorktree: found }
      }) })
    }
    if (changed) { syncTabState(); broadcastState(); persistProfileTabs() }
  } finally { readingWslBranches = false }
}
