import type { TerminalViewHandoff } from '../main/tool-terminal.js'

const terminals = new Map<string, { profileId: string; capture(): Promise<TerminalViewHandoff[]> }>()

export function registerTerminalHandoff(profileId: string, id: string, capture: () => Promise<TerminalViewHandoff[]>): () => void {
  const entry = { profileId, capture }
  terminals.set(id, entry)
  return () => { if (terminals.get(id) === entry) terminals.delete(id) }
}

export async function flushTerminalHandoff(id: string): Promise<void> {
  const entry = terminals.get(id)
  if (!entry || !window.copilotDesktop.toolTerminalHandoff) return
  // A view that closed before capture finished falls back to the terminal service's replay.
  try {
    const frames = await entry.capture()
    if (terminals.get(id) === entry) await window.copilotDesktop.toolTerminalHandoff(entry.profileId, id, frames)
  } catch { /* An unavailable source must not prevent moving or closing its tool window. */ }
}
