/**
 * window.copilotDesktop, the meetings part. Its calls are answered in src/main/main-ipc-meetings.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { DesktopBridgeParts } from './parts.js'

export interface MeetingsBridge {
  /** The person's controls for a review meeting between sessions. `join` adds the session `tabId` to it, reviewing as `role`;
   * `remove` takes out the outside agent whose seat id is `tabId`, joined or only invited. */
  meetingAction(meetingId: string, action: 'stop' | 'resume' | 'join' | 'invite-wsl' | 'remove' | 'transcript' | 'use-answer', tabId?: string, role?: string, target?: string): Promise<void>
  /** Remove finished items from the meeting strip: a closed meeting with all its runs, or finished runs. Display only. */
  hideStripItems(request: { meetings: string[]; groups: string[] }): Promise<void>
  sessionChatAction(tabId: string, action: import('../main/session-chat-types.js').SessionChatAction): Promise<void>
  /** Invite an outside agent to review: returns the invitation to paste into it, also put on the clipboard. `short`: the
   * agent has the meeting tools, so the invitation names only them (refused when the tools are not served). */
  meetingInvite(meetingId: string, name: string, role?: string, short?: boolean): Promise<string>
  /** Let an outside agent host a meeting: returns the host invitation, also put on the clipboard. `folder`: its project, or null. */
  meetingHostInvite(folder: string | null, short?: boolean): Promise<string>
}

export const meetingsBridge = ({ ipcRenderer }: DesktopBridgeParts): MeetingsBridge => ({
  meetingAction: (meetingId, action, tabId, role, target) => ipcRenderer.invoke('desktop:meeting-action', meetingId, action, tabId, role, target),
  hideStripItems: (request) => ipcRenderer.invoke('desktop:hide-strip-items', request),
  sessionChatAction: (tabId, action) => ipcRenderer.invoke('desktop:session-chat-action', tabId, action),
  meetingInvite: (meetingId, name, role, short) => ipcRenderer.invoke('desktop:meeting-invite', meetingId, name, role, short),
  meetingHostInvite: (folder, short) => ipcRenderer.invoke('desktop:meeting-host-invite', folder, short),
})
