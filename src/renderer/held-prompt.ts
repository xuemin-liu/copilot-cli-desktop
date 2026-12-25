// No Node imports: the renderer bundles this file.

/**
 * Send now for a held scheduled prompt. When its session changed since it was scheduled (folder, CLI version or
 * permissions), the person sees the change and confirms it before this prompt and the later repeats go there.
 */
export async function sendHeldPrompt(id: string): Promise<void> {
  const recipient = await window.copilotDesktop.scheduleRecipient(id)
  if (recipient === null) { await window.copilotDesktop.scheduleOccurrenceAction(id, 'send-now'); return }
  const message = recipient.unconfirmed
    ? `Desktop could not verify your last input in Copilot. Check that no questions are queued and the prompt is empty.\n\n${recipient.change ? 'The session also changed. ' + recipient.change + '\n\n' : ''}Resume automatic sends and send this prompt here?`
    : `This session changed since the prompt was scheduled.\n\nNow: ${recipient.change}\n\nSend this prompt, and its later repeats, to the session as it is now?`
  if (!window.confirm(message)) return
  // The token is the session shown here: if it changes again before this arrives, Desktop asks again.
  await window.copilotDesktop.scheduleOccurrenceAction(id, 'send-now-here', recipient.token)
}

export function heldPromptError(error: unknown): string {
  const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
  return text || 'The scheduled prompt changed or could not be updated.'
}
