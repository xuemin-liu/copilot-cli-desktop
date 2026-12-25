// No Node imports: the renderer bundles this file.
import type { DesktopSessionTab } from '../main/types.js'
import type { KeepGoingView } from '../main/keep-going.js'
import type { ScheduleEnd, ScheduleView } from '../main/workflow-schedules.js'

/** Tabs that can take keep going and scheduled prompts at all: local, foreground Copilot sessions. Main checks the rest. */
export function keepGoingAvailable(tab: DesktopSessionTab): boolean {
  return (!tab.wslDistro || tab.sessionPermissionPreset !== 'read-only') && !tab.cli && !tab.remote && !tab.sideChat && !tab.tempReviewer && !tab.reviewer
}

export function scheduleRecipient(tab: DesktopSessionTab): string | null {
  return tab.wslDistro ? tab.wslPromptRecipient ?? null : tab.lastSessionId
}

export function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** "in 42 s", "in 3 min", or "now". */
export function countdown(at: number, now: number): string {
  const seconds = Math.ceil((at - now) / 1_000)
  if (seconds <= 0) return 'now'
  return seconds < 120 ? `in ${seconds} s` : `in ${Math.round(seconds / 60)} min`
}

export function keepGoingStatus(view: KeepGoingView, now: number): string {
  const used = `${view.used} of ${view.budget} nudges used`
  if (view.state === 'nudging') return `Nudging · ${used}`
  if (view.state === 'stopped') return `Stopped: ${view.stopLabel ?? ''} · ${used}`
  return view.dueAt === null ? `On · waits for the session to finish its turn · ${used}` : `Next nudge ${countdown(view.dueAt, now)} · ${used}`
}

export function keepGoingSignals(view: KeepGoingView): string {
  const common = 'It also stops after two nudges with no tool use, a model error, when its nudges run out, or when you type in the session.'
  return view.signals === 'report-and-marker'
    ? `Stops when the agent files its task report (ready, blocked, needs input or failed) or ends an answer with KEEP-GOING: DONE. ${common}`
    : `Stops when the agent ends an answer with KEEP-GOING: DONE. This session cannot file task reports. ${common}`
}

function endLabel(end: ScheduleEnd): string {
  switch (end.kind) {
    case 'none': return ''
    case 'count': return ` · ${end.count} times`
    case 'until': return ` · until ${clockTime(end.at)}`
    case 'marker': return ' · until the agent says done'
  }
}
const END_REASONS: Record<NonNullable<ScheduleView['endReason']>, string> = {
  sent: 'Sent', count: 'Finished its count', until: 'Reached its end time', done: 'The agent said done', deleted: 'Deleted', discarded: 'Discarded', skipped: 'Not answered',
}

export function scheduleLabel(view: ScheduleView): string {
  const when = view.kind === 'once' ? 'Once' : `Every ${view.everyMinutes} min${endLabel(view.end)}`
  if (view.state === 'ended') return `${when} · ${END_REASONS[view.endReason ?? 'deleted']}${view.sent ? ` · sent ${view.sent}` : ''}`
  if (view.pending?.hold === 'missed') return `${when} · missed its time (${clockTime(view.pending.dueAt)})`
  if (view.pending?.hold === 'receipt') return `${when} · waiting for you to check the last input in Copilot`
  if (view.pending?.hold === 'target') return `${when} · not sent: the session could not take it`
  if (view.pending) return `${when} · ${view.pending.state === 'begun' ? 'sending' : 'due, waits for the session to be idle'}`
  return `${when}${view.nextAt !== null ? ` · next ${clockTime(view.nextAt)}` : ''}${view.sent ? ` · sent ${view.sent}` : ''}`
}

/** The next time of day at "HH:MM", today or else tomorrow; null for an unreadable value. */
export function nextTimeOfDay(value: string, now: number): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1]), minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  const at = new Date(now).setHours(hours, minutes, 0, 0)
  if (at > now) return at
  // A spring gap may have shifted today's hour. Use the requested time again tomorrow.
  const today = new Date(now)
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, hours, minutes).getTime()
}
