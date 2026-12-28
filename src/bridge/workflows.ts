/**
 * window.copilotDesktop, the workflows part. Its calls are answered in src/main/main-ipc-workflows.ts and src/main/main.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { DesktopBridgeParts } from './parts.js'

export interface WorkflowsBridge {
  createTask(tabId:string,title:string,replace:boolean):Promise<void>
  taskAction(id: string, action: import('../main/workflow-types.js').TaskAction): Promise<void>
  enrollFollowup(taskId:string,url:string,reviewers:string[],failedChecks:boolean,completeOnMerge?:boolean,options?:{role?:'author'|'follow-up';includeExisting?:boolean}):Promise<void>
  saveFollowupDefault(projectId:string,url:string,reviewers:string[],checks:boolean,completeOnMerge:boolean):Promise<void>
  removeFollowupDefault(projectId:string):Promise<void>
  deliveryAction(id: string, action: 'retry' | 'discard'): Promise<void | 'checking-history'>
  /** Keep going for one Copilot tab (docs/keep-going.md). */
  setKeepGoing(tabId: string, enabled: boolean, options?: { recipient?: string | null | undefined; delaySeconds?: number; budget?: number; message?: string; confirmation?: string }): Promise<void>
  keepGoingAction(tabId: string, action: 'more' | 'dismiss'): Promise<void>
  createProjectSchedule(input: import('../main/project-schedules.js').ProjectScheduleInput): Promise<void>
  projectScheduleAction(id: string, action: import('../main/project-schedules.js').ScheduleAction): Promise<void>
  /** Scheduled prompts (docs/scheduled-prompts.md). `at`: epoch ms of the one shot or the first repeat. */
  scheduleEdit(tabId: string, id: string): Promise<import('../main/workflow-schedules.js').ScheduleEdit>
  createSchedule(tabId: string, input: { recipient?: string | null | undefined; editId?: string; revision?: string; text: string; kind: 'once' | 'every'; at: number; everyMinutes?: number; end?: import('../main/workflow-schedules.js').ScheduleEnd }): Promise<void>
  deleteSchedule(id: string): Promise<void>
  /** `send-now-here`: the person confirmed sending it, and the later repeats, to the session they saw (`token`). */
  scheduleOccurrenceAction(id: string, action: 'send-now' | 'send-now-here' | 'discard', token?: string): Promise<void>
  /** How the session of a held prompt changed since it was scheduled (folder, CLI, permissions), with the token that
   * confirms exactly that recipient; null when it did not change. */
  scheduleRecipient(id: string): Promise<{ change: string; token: string; unconfirmed?: boolean } | null>
}

export const workflowsBridge = ({ ipcRenderer }: DesktopBridgeParts): WorkflowsBridge => ({
  createTask: (tabId,title,replace) => ipcRenderer.invoke('desktop:task-create',tabId,title,replace),
  taskAction: (id, action) => ipcRenderer.invoke('desktop:task-action', id, action),
  enrollFollowup: (taskId, url, reviewers, checks,completeOnMerge=false,options={}) => ipcRenderer.invoke('desktop:followup-enroll', taskId, url, reviewers, checks,completeOnMerge,options),
  saveFollowupDefault:(projectId,url,reviewers,checks,complete)=>ipcRenderer.invoke('desktop:followup-default-save',projectId,url,reviewers,checks,complete),
  removeFollowupDefault:projectId=>ipcRenderer.invoke('desktop:followup-default-remove',projectId),
  deliveryAction: (id, action) => ipcRenderer.invoke('desktop:delivery-action', id, action),
  setKeepGoing: (tabId, enabled, options) => ipcRenderer.invoke('desktop:keep-going-set', tabId, enabled, options),
  keepGoingAction: (tabId, action) => ipcRenderer.invoke('desktop:keep-going-action', tabId, action),
  createProjectSchedule: input => ipcRenderer.invoke('desktop:project-schedule-create', input),
  projectScheduleAction: (id, action) => ipcRenderer.invoke('desktop:project-schedule-action', id, action),
  scheduleEdit: (tabId, id) => ipcRenderer.invoke('desktop:schedule-edit', tabId, id),
  createSchedule: (tabId, input) => ipcRenderer.invoke('desktop:schedule-create', tabId, input),
  deleteSchedule: (id) => ipcRenderer.invoke('desktop:schedule-delete', id),
  scheduleOccurrenceAction: (id, action, token) => ipcRenderer.invoke('desktop:schedule-occurrence', id, action, token),
  scheduleRecipient: (id) => ipcRenderer.invoke('desktop:schedule-recipient', id),
})
