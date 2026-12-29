/**
 * Meeting requests from windows: checks that a request comes from the right window, and host invitations.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  documentMeeting,
  meetingInWindow,
  runInWindow,
} from './meeting-windows.js'
import { join } from 'node:path'
import {
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainInvokeEvent,
} from 'electron'
import { isLocalFilesystemPath } from './external-targets.js'
import {
  guestHelperCommand,
  guestHostInvitation,
} from './meeting-guests.js'
import type { TempReviewerGroupView } from './types.js'
import { guestRoot } from './main-wsl-meetings.js'
import { meetingViews } from './main-meeting-commands.js'
import {
  guestMailbox,
  guestMcp,
  meetingControl,
  meetingReviewers,
} from './main.js'
import {
  desktopConfig,
  guestEndpointWrite,
  mainWindow,
  multipleDocuments,
  tabsState,
} from './main-variables.js'
import { sessionWindowId } from './main-session-windows.js'

function stripDocumentId(event: IpcMainInvokeEvent): string | null {
  if (event.sender === mainWindow?.webContents) return null
  const id = sessionWindowId(event.sender)
  if (!id) throw new Error('The session window is no longer open.')
  return id
}

export function assertRunWindow(event: IpcMainInvokeEvent, group: Pick<TempReviewerGroupView, 'hostTabId' | 'profileId'>): void {
  if (multipleDocuments && !runInWindow(tabsState.tabs, group, stripDocumentId(event), desktopConfig.activeProfileId)) {
    throw new Error('Reviewer controls belong to another window.')
  }
}

export function assertMeetingWindow(event: IpcMainInvokeEvent, meetingId: string): void {
  if (!multipleDocuments) return
  const meeting = meetingViews().find(view => view.id === meetingId)
  const groups = meetingReviewers.list()
  const tabs = tabsState.tabs
  if (!meeting || !meetingInWindow(documentMeeting(meeting, tabs, groups), tabs, groups, stripDocumentId(event), desktopConfig.activeProfileId)) {
    throw new Error('Meeting controls are unavailable in this window.')
  }
}

/**
 * A host invitation: a seat whose outside agent may start one meeting of its own. Only the person makes one (this IPC, or
 * File → Host a Meeting from an Outside Agent…). `folder` is the project the person picked, whose changes the desktop
 * may attach; null for none. `short`: the agent has the meeting tools, so the invitation names only them.
 */
export async function inviteHost(folder: string | null, short = false): Promise<string> {
  // Git will read this folder: only one on this computer, as for every other path the desktop opens.
  if (folder !== null && !isLocalFilesystemPath(folder)) throw new Error(`${folder} is not on this computer. Pick a local project folder.`)
  if (short && guestMcp.url() === null) throw new Error('The meeting tools are not served, so the agent needs the full invitation.')
  await meetingControl.port()
  await guestEndpointWrite
  const { seat, token } = guestMailbox.invite('', 'Outside agent', null, { kind: 'host', folder })
  const helper = join(guestRoot(), process.platform === 'win32' ? 'meeting-guest.ps1' : 'meeting-guest.sh')
  const invitation = guestHostInvitation({ token, helper: guestHelperCommand(helper), tools: guestMcp.url() !== null, toolsOnly: short, folder: seat.folder })
  clipboard.writeText(invitation)
  return invitation
}

/** The menu's way to a host invitation: ask whether to attach a project's changes, then copy the invitation. */
export async function inviteHostFromMenu(): Promise<void> {
  const window = BrowserWindow.getFocusedWindow() ?? undefined
  const options = {
    type: 'question' as const,
    title: 'Host a meeting from an outside agent',
    message: 'Let an outside agent, such as Claude Code, host a review meeting?',
    // With no meeting open there is no meeting strip to show the address, and a short invitation needs the agent to reach it.
    detail: 'You get an invitation to paste into the agent. It starts the meeting and answers the reviewers you add. To let it attach its uncommitted changes, pick its project folder.'
      + (guestMcp.usesFallbackPort() ? `\n\nThe usual port for the meeting tools was taken, so this run serves them at ${guestMcp.url()}. An agent set up with another address needs this one, and it can change when the desktop restarts.` : ''),
    buttons: ['Pick a Project Folder…', 'No Changes', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    // Offered only while the tools are served: an agent that has them needs only the short invitation.
    ...(guestMcp.url() !== null ? { checkboxLabel: 'Short invitation: the agent has the copilot-meeting tools', checkboxChecked: false } : {}),
  }
  const choice = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
  if (choice.response === 2) return
  let folder: string | null = null
  if (choice.response === 0) {
    const picked = window
      ? await dialog.showOpenDialog(window, { title: 'The agent\'s project folder', properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ title: 'The agent\'s project folder', properties: ['openDirectory'] })
    if (picked.canceled || !picked.filePaths[0]) return
    folder = picked.filePaths[0]
  }
  await inviteHost(folder, choice.checkboxChecked === true)
  const done = {
    type: 'info' as const,
    title: 'Host invitation copied',
    message: 'The host invitation is on the clipboard.',
    detail: 'Paste it into the agent on this computer, with what you want reviewed. Unused, it expires in 15 minutes. Once the agent starts the meeting, its bar appears here: add the reviewers from it.',
  }
  if (window) await dialog.showMessageBox(window, done)
  else await dialog.showMessageBox(done)
}
