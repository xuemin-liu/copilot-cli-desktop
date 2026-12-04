// No Node imports: the renderer bundles this file.

/**
 * Send now for a held scheduled prompt. When its session changed since it was scheduled (folder, CLI version or
 * permissions), the person sees the change and confirms it before this prompt and the later repeats go there.
 */
export async function sendHeldPrompt(id: string): Promise<void> {
  const change = await window.copilotDesktop.scheduleRecipient(id)
  if (change !== null && !window.confirm(`This session changed since the prompt was scheduled.\n\nNow: ${change}\n\nSend this prompt, and its later repeats, to the session as it is now?`)) return
  await window.copilotDesktop.scheduleOccurrenceAction(id, change === null ? 'send-now' : 'send-now-here')
}

export function heldPromptError(error: unknown): string {
  const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
  return text || 'The scheduled prompt changed or could not be updated.'
}
