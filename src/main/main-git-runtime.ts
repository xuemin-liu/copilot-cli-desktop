/**
 * Git in the main process: the Git service and its shortcut, trust stores, the meeting Git runner and turn
 * checkpoints.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import {
  app,
  type BrowserWindow,
} from 'electron'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import {
  GitRunner,
  resolveGitExecutable,
} from './git-runner.js'
import { CheckpointStore } from './checkpoint-store.js'
import { TurnCheckpoints } from './turn-checkpoints.js'
import {
  checkpointGate,
  resolveCheckpointTarget,
} from './turn-checkpoint-target.js'
import { GitTrustStore } from './git-trust.js'
import { copilotSessionRoot } from './session-fork.js'
import type { SessionState } from './git-resolver.js'
import {
  sessionForTools,
  sessionWindows,
} from './main-tool-windows.js'
import { restoreMainWindow } from './main-window-tray.js'
import {
  linuxTurns,
  projectTools,
  writeAppLog,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { activateProfile } from './main-workspace-switch.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { activateSessionTab } from './main-session-names.js'
import { documentActor } from './main-ipc-helpers.js'

/** A native page can be in front while a different session is selected in the launcher. */
export async function toggleBrowserGit(pageId: number): Promise<void> {
  const page = projectToolService?.pageOwner(pageId)
  if (!page || shuttingDown()) return
  let window = mainWindow
  if (multipleDocuments && page.ownerId) {
    const session = sessionForTools(page.profileId, page.ownerId)
    if (!session) return
    activateSessionTab(session.id)
    window = sessionWindows.get(session.id) ?? null
    // A newly opened document will read the selected Git tab with its initial state.
    if (window?.webContents.isLoading()) {
      const actor = documentActor(window.webContents)
      if (actor) await projectTools().action(page.profileId, { type: 'add', kind: 'git' }, actor)
      return
    }
  } else if (!page.global && multipleDocuments && page.profileId !== desktopConfig.activeProfileId) {
    await activateProfile(page.profileId)
    if (desktopConfig.activeProfileId !== page.profileId) return
  }
  if (!window || window.isDestroyed()) return
  if (multipleDocuments && window === mainWindow) restoreMainWindow()
  window.webContents.send('desktop:git-toggle')
}
export function installGitShortcut(window: BrowserWindow): void {
  // Intercept Ctrl+Shift+G before the CLI can receive ^G. Manual pop-outs have no Git panel.
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || !input.shift || !(input.control || input.meta)) return
    if (input.key.toLowerCase() !== 'g' || (window !== mainWindow && !documentActor(window.webContents))) return
    event.preventDefault()
    window.webContents.send('desktop:git-toggle')
  })
}

/** Whether a session is in the middle of something (a turn, an approval, starting up), idle, or no longer running at all. */
export function sessionStateOf(tabId: string): SessionState {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || !managedTabs.has(tabId) || (tab.status !== 'starting' && tab.status !== 'running' && tab.status !== 'approval-needed')) return 'gone'
  return tab.status === 'starting' || tab.status === 'approval-needed' || tab.activity === 'working' ? 'busy' : 'idle'
}

/** What the person accepted about repositories' Git settings, shared by the Git panel and meetings so one answer counts in both. */
let sharedGitTrust: GitTrustStore | null = null
export function gitTrustStore(): GitTrustStore {
  sharedGitTrust ??= new GitTrustStore(join(app.getPath('userData'), 'git-trust.json'))
  return sharedGitTrust
}

/**
 * Turn checkpoints: snapshots of a session's working folder at the start and end of each turn, kept under the app's
 * data folder and never in the person's repository. Null without a usable Git; found again on the next try.
 */
interface CheckpointRuntime { store: CheckpointStore; turns: TurnCheckpoints }
export let checkpointRuntime: Promise<CheckpointRuntime | null> | null = null
export function turnCheckpointRuntime(): Promise<CheckpointRuntime | null> {
  checkpointRuntime ??= (async (): Promise<CheckpointRuntime | null> => {
    const executable = await resolveGitExecutable()
    if (!executable) return null
    const runner = new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') })
    const store = new CheckpointStore({ root: join(app.getPath('userData'), 'checkpoints'), runner })
    // A turn left open by the last run of the app never got its end snapshot.
    await store.closeOpenTurns()
    const turns = new TurnCheckpoints({
      store,
      enabled: () => desktopConfig.turnCheckpoints && !shuttingDown(),
      resolve: async (tabId) => {
        const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
        const session = managedTabs.get(tabId)?.session
        // Another CLI's tab has no event log to mark its turns, a remote session's files are elsewhere, and a side chat cannot edit.
        if (!tab || !session || tab.cli || tab.remote || tab.sideChat || !tab.lastSessionId || !session.sessionCwd) return null
        const profile = desktopConfig.profiles.find((candidate) => candidate.id === tab.workspaceProfileId)
        if (!profile || profile.wsl) return null
        return resolveCheckpointTarget({ sessionId: tab.lastSessionId, cwd: session.sessionCwd, projectPath: profile.path })
      },
      // The Git panel's own checks, made again right before every snapshot.
      gate: (target) => checkpointGate(target, { executable, runner, trust: gitTrustStore() }),
      onError: (error) => { void writeAppLog(`Turn checkpoint failed: ${redactDiagnosticText(String(error)).slice(0, 300)}`).catch(() => {}) },
    })
    return { store, turns }
  })().catch(() => null)
  void checkpointRuntime.then((runtime) => { if (!runtime) checkpointRuntime = null })
  return checkpointRuntime
}
/** Tell the turn tracker something happened in a tab. Calls keep their order; nothing waits for a snapshot. */
export function noteTurn(event: (turns: TurnCheckpoints) => void): void {
  if (!desktopConfig.turnCheckpoints && !checkpointRuntime) return
  void turnCheckpointRuntime().then((runtime) => { if (runtime) event(runtime.turns) }).catch(() => {})
}
/** Old snapshots go, and their disk space comes back, a while after the app starts. */
export function pruneTurnCheckpoints(): void {
  if (!desktopConfig.turnCheckpoints || shuttingDown()) return
  void linuxTurns.prune().catch(() => writeAppLog('Could not prune WSL turn checkpoints.').catch(() => {}))
  const root = copilotSessionRoot(process.env)
  void turnCheckpointRuntime().then(async (runtime) => {
    // Without the session folder nothing can be told apart, so nothing is taken for deleted.
    const readable = await access(root).then(() => true, () => false)
    await runtime?.store.prune({ sessionExists: (sessionId) => !readable || access(join(root, sessionId)).then(() => true, () => false) })
  }).catch((error) => writeAppLog(`Could not prune turn checkpoints: ${redactDiagnosticText(String(error)).slice(0, 300)}`).catch(() => {}))
}
