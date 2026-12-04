/**
 * The Git panels of this window that keep their commit message drafts in main, by tool tab id. Before a Git tab moves to
 * another window (or its window closes), its drafts are sent now rather than after the usual pause, so the window that
 * shows it next finds the last thing typed.
 */
const flushers = new Map<string, () => Promise<void>>()

export function registerGitDraftFlusher(tabId: string, flush: () => Promise<void>): () => void {
  flushers.set(tabId, flush)
  return () => { if (flushers.get(tabId) === flush) flushers.delete(tabId) }
}

/** Send the tab's drafts to main now. Resolves when main has kept them; rejects when it refused them. */
export async function flushGitDrafts(tabId: string): Promise<void> {
  await flushers.get(tabId)?.()
}
