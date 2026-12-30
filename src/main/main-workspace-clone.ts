/** Local workspace cloning. As in main-workspaces, read shared main-process state only inside functions. */
import { join } from 'node:path'
import {
  app,
  dialog,
  type IpcMainInvokeEvent,
} from 'electron'
import { workspaceRoomProblem } from './desktop-config.js'
import { samePath } from './host-path.js'
import {
  cloneWorkspace,
  type CloneResult,
} from './workspace-clone.js'
import { CloneProblem } from './workspace-clone-source.js'
import { meetingGitRunner } from './main.js'
import { assertMainWindowSender } from './main-file-tabs.js'
import {
  activateWorkspace,
  workspacesInUse,
} from './main-session-start.js'
import { shuttingDown } from './main-state.js'
import {
  configWritesBlocked,
  desktopConfig,
  mainWindow,
} from './main-variables.js'
import { activateProfile } from './main-workspace-switch.js'

let active: { id: string; cancel(): void; done: Promise<CloneResult> } | undefined

export function cloningWorkspace(): boolean { return !!active }

export function stopWorkspaceClone(): Promise<CloneResult> | undefined {
  active?.cancel()
  return active?.done
}

export function cancelWorkspaceClone(event: IpcMainInvokeEvent, id: unknown): void {
  assertMainWindowSender(event)
  if (active && active.id === id) active.cancel()
}

export async function startWorkspaceClone(event: IpcMainInvokeEvent, id: unknown, input: unknown, folder: unknown): Promise<CloneResult> {
  assertMainWindowSender(event)
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid clone request.')
  if (active) return { status: 'failed', message: 'Wait for the current clone to finish or cancel it first.' }
  const owner = mainWindow!
  const controller = new AbortController()
  const { signal } = controller
  let adding = false
  const cancel = () => { if (!adding) controller.abort() }
  event.sender.on('did-start-navigation', cancel)
  event.sender.on('render-process-gone', cancel)
  event.sender.on('destroyed', cancel)
  try {
    const done = cloneWorkspace(input, folder, {
      async pickParent() {
        const choice = await dialog.showOpenDialog(owner, {
          title: 'Choose a local parent folder for the clone', properties: ['openDirectory'], defaultPath: app.getPath('home'),
        })
        return choice.canceled ? null : choice.filePaths[0] ?? null
      },
      async confirm(address, target) {
        const answer = await dialog.showMessageBox(owner, {
          type: 'question', title: 'Clone repository', message: 'Clone this repository on this computer?',
          detail: 'Source\n' + address + '\n\nNew folder\n' + target
            + '\n\nGit will use your local sign-in. Submodules and Git LFS contents will not be downloaded. No session will start.',
          buttons: ['Cancel', 'Clone'], defaultId: 0, cancelId: 0, signal,
        })
        return answer.response === 1
      },
      git: () => meetingGitRunner(),
      check(target) {
        assertMainWindowSender(event)
        if (shuttingDown() || configWritesBlocked || owner.isDestroyed()) throw new CloneProblem('Desktop cannot add a workspace right now.')
        // The shared Git runner directs hooks here. Even the first clone must leave this path empty.
        if (target && samePath(target, join(app.getPath('userData'), 'git-no-hooks'))) {
          throw new CloneProblem('Desktop reserves this folder for Git. Choose a different name.')
        }
        const problem = workspaceRoomProblem(desktopConfig, workspacesInUse())
        if (problem) throw new CloneProblem(problem)
      },
      projectPaths: () => desktopConfig.profiles.flatMap(profile => profile.wsl ? [] : [profile.path]),
      progress(phase, percent) {
        if (!signal.aborted) event.sender.send('desktop:workspace-clone-progress', { id, phase, percent })
      },
      async register(target) {
        // The synchronous activation commits the new workspace. A late Cancel cannot undo it.
        adding = true
        const profile = activateWorkspace(target, { manualSessionStart: true })
        await activateProfile(profile.id, { allowFreshSession: false })
      },
    }, signal)
    active = { id, cancel, done }
    return await done
  } finally {
    active = undefined
    event.sender.removeListener('did-start-navigation', cancel)
    event.sender.removeListener('render-process-gone', cancel)
    event.sender.removeListener('destroyed', cancel)
  }
}
