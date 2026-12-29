/**
 * The Git service instance of the main process.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { githubCliApi } from './workflow-github.js'
import { join } from 'node:path'
import {
  app,
  dialog,
  shell,
} from 'electron'
import { GitService } from './git-service.js'
import { projectActivity } from './git-branch.js'
import {
  GitRunner,
  resolveGitExecutable,
} from './git-runner.js'
import {
  gitViewShown,
  shellWindowByContentsId,
} from './main-tool-windows.js'
import {
  dormantFolderReads,
  shuttingDown,
} from './main-state.js'
import {
  gitTrustStore,
  sessionStateOf,
} from './main-git-runtime.js'
import { reviewerAreaBase } from './main-reviewer-tasks.js'
import { withSessionWorktree } from './main-session-close.js'
import {
  gitResolvers,
} from './main.js'
import {
  desktopConfig,
  gitService,
  gitServiceStopped,
  mainWindow,
  projectToolService,
  setGitService,
  tabsState,
} from './main-variables.js'

export function gitServiceInstance(): GitService | null {
  if (gitServiceStopped || shuttingDown()) return null
  gitService ?? setGitService(new GitService({
    getRuntime: async () => {
      const executable = await resolveGitExecutable()
      return executable ? { executable, runner: new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(app.getPath('userData'), 'git-no-hooks') }) } : null
    },
    trustStore: gitTrustStore(),
    worktreeGithubApi: (signal) => githubCliApi(app.getPath('userData'), signal),
    resolveProject: (profileId) => desktopConfig.profiles.find((profile) => profile.id === profileId)?.path ?? null,
    onProgress: (subscriberId, profileId, event) => {
      shellWindowByContentsId(subscriberId)?.webContents.send('desktop:git-progress', { profileId, event })
    },
    onChanged: (subscriberId, profileId, view) => {
      shellWindowByContentsId(subscriberId)?.webContents.send('desktop:git-changed', { profileId, view })
    },
    // A branch switch rewrites files, so it is refused while a session in the project is working and otherwise confirmed in a native window.
    sessionActivity: (profileId) => projectActivity(tabsState.tabs, profileId, Date.now()),
    // A repository a session was asked to resolve a pull in: the panel's writes there wait for it.
    resolverFor: (folder) => gitResolvers.forFolder(folder, sessionStateOf),
    // Folders the profile's sessions report running in; the service lists those that are worktrees of its repositories.
    sessionWorktrees: (profileId) => tabsState.tabs.flatMap(tab => {
      const cwd = tab.sessionCwd ?? tab.launchWorktreePath
      return tab.workspaceProfileId === profileId && cwd ? [cwd] : []
    }),
    storageTerminalFolders: () => projectToolService?.storageTerminalFolders() ?? [],
    storageReviewerRoot: reviewerAreaBase(),
    withStorageWorktree: withSessionWorktree,
    // A dormant CLI may have only a saved checkout path. Keep it protected even before its first restart.
    liveSessionFolders: () => tabsState.tabs.flatMap((tab) => {
      if (tab.status !== 'dormant') return tab.status !== 'completed' && tab.status !== 'crashed' ? [tab.sessionCwd ?? null] : []
      if (dormantFolderReads.has(tab.id)) return [null]
      const folder = tab.sessionCwd ?? tab.launchWorktreePath
      return folder ? [folder] : []
    }),
    // Discarding saves a copy of each tracked file here first, and sends untracked files to the Recycle Bin (never deletes them outright).
    snapshotDirectory: join(app.getPath('userData'), 'git-discarded'),
    trash: (absolutePath) => shell.trashItem(absolutePath),
    confirm: async (_profileId, request, subscriberId) => {
      // Asked over the window the request came from: a Git tab's own window, or the main one.
      const window = (subscriberId === undefined ? null : shellWindowByContentsId(subscriberId)) ?? mainWindow
      if (!window || window.isDestroyed()) return false
      const answer = await dialog.showMessageBox(window, {
        type: request.danger ? 'warning' : 'question', buttons: [request.confirmLabel, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
        title: request.title, message: request.title, detail: request.detail,
      })
      return answer.response === 0
    },
    // Hidden or minimized windows (including tray mode), shutdown and migration all pause refreshing.
    // Match recomputeGitPause, including Git panels in visible session windows.
    shouldPause: () => shuttingDown() || !gitViewShown(),
  }))
  return gitService
}
