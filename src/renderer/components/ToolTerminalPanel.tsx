import { useEffect, useMemo, useState } from 'react'
import type { JSX } from 'react'
import TerminalTab from '../../../vendor/myterminal/renderer.mjs'
import { terminalEnvironmentLabel, type ToolTab } from '../../main/tool-tabs.js'
import type { TerminalExcerpt } from '../../main/terminal-quote.js'
import { isWindows } from '../platform.js'
import { createMyTerminalHost } from '../myterminal-host.js'
import type { Snapshot } from '../myterminal-host.js'
import { insertIntoPrompt } from '../prompt-insert.js'
import { registerTerminalHandoff } from '../tool-terminal-handoff.js'
import { SettingsDialog } from '../../../vendor/myterminal/desktop-renderer.mjs'

/** Desktop lifecycle and current-session action; terminal behavior comes from MyTerminal. */
export function ToolTerminalPanel({ profileId, tab, active, promptTargetId, promptUnavailable, previewQuote, insert = insertIntoPrompt }: { profileId: string; tab: ToolTab; active: boolean; promptTargetId: string | null
  previewQuote?: (text: string, excerpt: TerminalExcerpt) => void
  /** Why Add to prompt is off, when it is off for a reason other than there being no session (a tab in its own window). */
  promptUnavailable?: string; insert?: (tabId: string, text: string) => boolean | Promise<boolean> }): JSX.Element {
  const [state, setState] = useState<Snapshot | null>(null), [error, setError] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [attached, setAttached] = useState(false)
  const host = useMemo(() => createMyTerminalHost(profileId, tab.id, next => { setState(next); if (next.generation) setAttached(true) }, setError), [profileId, tab.id])
  host.setActive(active)
  useEffect(() => { host.start(); return () => host.stop() }, [host])
  useEffect(() => registerTerminalHandoff(profileId, tab.id, host.capture), [host, profileId, tab.id])
  const descriptor = useMemo(() => ({ id: tab.id, channelId: tab.id, sessionId: tab.terminal?.connectionId, label: tab.label || tab.title, isLocal: tab.kind !== 'ssh',
    splitChannelId: state?.splitId, splitConfig: state?.splitId ? { ...tab.terminal } : null,
    wslDistro: tab.kind === 'wsl' ? tab.terminal?.distro || 'Default' : null, config: tab.terminal ?? {} }), [tab.id, tab.kind, tab.title, tab.label, tab.terminal, state?.splitId])
  const addToPrompt = (): void => {
    const terminal = host.getTerminal(); if (!terminal || !promptTargetId) return
    let text = terminal.getSelection()
    const splitText = previewQuote && state?.splitId && host.getTerminal(state.splitId)?.getSelection()
    if (text && splitText) { setError('Select text in only one pane.'); return }
    const excerpt = splitText ? 'split-selection' : text ? 'selection' : 'recent'
    if (splitText) text = splitText
    if (!text) {
      const buffer = terminal.buffer.active, lines: string[] = []
      for (let row = Math.max(0, buffer.length - 80); row < buffer.length; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? '')
      const output = lines.join('\n')
      text = previewQuote ? output.replace(/^\n+|\n+$/g, '') : output.trim()
    }
    if (!text) { setError('No terminal output to add'); return }
    if (previewQuote) {
      setError('')
      try { previewQuote(text, excerpt) }
      catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
      return
    }
    void Promise.resolve().then(() => insert(promptTargetId, `Terminal ${tab.id}:\n${text.slice(-11000)}`)).then(inserted => {
      if (!inserted && insert === insertIntoPrompt) setError('The current session is unavailable')
    }).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)))
  }
  const environment = terminalEnvironmentLabel(tab, isWindows, state?.distro)
  const split = state?.splitId && terminalEnvironmentLabel(tab, isWindows, state.splitDistro)
  return <section className="tool-terminal-panel myterminal-embedded" aria-label="Terminal">
    <div className="tool-terminal-environment">
      <span title={environment}>{split && 'Main · '}{environment}</span>
      {split && <span title={split}>Split · {split}</span>}
    </div>
    {attached && <div className="tool-terminal-screen">
      <TerminalTab tab={descriptor} isActive={active} host={{ ...host, status: state?.status, generation: state?.generation, reconnectCountdown: state?.reconnectCountdown, remoteTools: tab.terminal?.transport === 'managed', toolbar: <>
        <button type="button" title="Terminal settings and backup" onClick={() => setSettingsOpen(true)}>⚙</button>
        <button type="button" title={!promptTargetId && promptUnavailable ? promptUnavailable
          : previewQuote ? 'Review the selection or recent main pane output for the owning session'
          : 'Add selected text, or recent output, to the current session'} disabled={!promptTargetId} onClick={addToPrompt}>Add to prompt</button></> }} />
    </div>}
    {settingsOpen && active && <SettingsDialog host={host} onClose={() => setSettingsOpen(false)} />}
    {error && <div className="tool-terminal-error" role="alert">{error}<button type="button" aria-label="Dismiss terminal error" onClick={() => setError('')}>×</button></div>}
    {state?.status !== 'running' && <footer className="tool-terminal-footer">
      {state?.reconnectExhausted && <span>Max reconnect attempts reached.</span>}
      <span>{state?.status === 'exited' ? `Exited (${state.exitCode})` : state?.status === 'error' ? state.error : state?.status === 'disconnected' ? 'Disconnected — connect to start this terminal' : 'Starting…'}</span>
      {state && ['disconnected', 'exited', 'error'].includes(state.status) && <button type="button" onClick={() => { setError(''); void host.connect() }}>{state.status === 'disconnected' ? 'Connect' : 'Reconnect'}</button>}
    </footer>}
  </section>
}
