import type { DesktopSessionTab } from './types.js'
import { tabSupportsTaskReporting } from './workflow-capabilities.js'

const messages = {
  prompt: 'Desktop could not read a submitted prompt. Check the session and track the work manually.',
  save: 'Desktop could not save the submitted request. Check the session and track the work manually.',
  capacity: 'Task storage is full. Finish or end an active task before tracking another.',
  context: 'Desktop could not save task details. Check the session for the latest changes.',
  binding: 'Desktop could not verify the reporting session. Check the session and set the outcome manually.',
  status: 'Desktop could not read the task status. Check the session and set the outcome manually.',
  report: 'Desktop could not accept the task report. Check the session and set the outcome manually.',
}
type Reason = keyof typeof messages

/** At most one entry per open tab, with a fixed set of reasons. Never log helper input or exception text. */
export class TaskWarnings {
  private readonly entries = new Map<string, { sessionId: string; reasons: Set<Reason> }>()

  constructor(private readonly log: (message: string) => void) {}

  warn(tab: DesktopSessionTab, reason: Reason): boolean {
    if (!tab.lastSessionId || !tabSupportsTaskReporting(tab)) return false
    let entry = this.entries.get(tab.id)
    if (entry?.sessionId !== tab.lastSessionId) {
      entry = { sessionId: tab.lastSessionId, reasons: new Set() }
      this.entries.set(tab.id, entry)
    }
    if (entry.reasons.has(reason)) return false
    entry.reasons.add(reason)
    const version = /^(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+]|$)/.exec(tab.cliVersion ?? '')?.[1] ?? 'unknown'
    this.log(`Task tracking: ${reason} (Copilot CLI ${version})`)
    return true
  }

  clear(tabId: string, ...reasons: Reason[]): boolean {
    const entry = this.entries.get(tabId)
    if (!entry) return false
    if (!reasons.length) return this.entries.delete(tabId)
    const before = entry.reasons.size
    for (const reason of reasons) entry.reasons.delete(reason)
    if (!entry.reasons.size) this.entries.delete(tabId)
    return before !== entry.reasons.size
  }

  views(tabs: readonly DesktopSessionTab[]): { tabId: string; message: string }[] {
    return tabs.flatMap(tab => {
      const entry = this.entries.get(tab.id)
      if (!entry || entry.sessionId !== tab.lastSessionId || !tabSupportsTaskReporting(tab)) return []
      return [{ tabId: tab.id, message: Array.from(entry.reasons, reason => messages[reason]).join(' ') }]
    })
  }
}
