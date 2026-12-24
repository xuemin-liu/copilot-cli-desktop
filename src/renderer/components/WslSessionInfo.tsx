import { Info } from 'lucide-react'
import { useId, useState, type JSX } from 'react'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import type { DesktopSessionTab } from '../../main/types.js'
import { isSideChatOtherCli } from '../../main/side-chat.js'
import { BrowserIcon, DesktopControlIcon, GitBranchIcon, SideChatIcon } from './Icons.js'

/** Explain the local counterpart of this CLI's toolbar, without offering actions the Linux session can't use. */
export function WslSessionInfo({ distro, cli, tools, detached = false }: {
  distro: string
  cli: SessionCli
  tools?: DesktopSessionTab['wslSessionTools']
  detached?: boolean
}): JSX.Element {
  const id = useId()
  const [open, setOpen] = useState(false)

  return <>
    <button type="button" className="wsl-info-toggle" popoverTarget={id}
      aria-label={`WSL · ${distro} toolbar features`} aria-expanded={open} title={`Toolbar features in WSL · ${distro}`}>
      WSL<span> · {distro}</span><Info aria-hidden="true" size={14} />
    </button>
    <div id={id} className="wsl-toolbar-info" popover="auto" role="region" tabIndex={0}
      aria-labelledby={id + '-heading'} onToggle={event => setOpen(event.newState === 'open')}>
      <h3 id={id + '-heading'}>{sessionCliLabel(cli)} in {distro}</h3>
      {!detached && <p><strong>Show tabs</strong> and <strong>Hide tabs</strong> affect only the tools panel.
        In a narrow window, it fills the session area.</p>}
      <div className="wsl-toolbar-actions">
        {!detached && <span><GitBranchIcon /> Git</span>}
        <span>{detached ? 'Show browser' : <><BrowserIcon /> Browser</>}</span>
        <span>Skills</span>
        <span>Attach files</span>
        <span><span aria-hidden="true">↻</span> Restart</span>
      </div>
      <p>Use Attach files at an idle prompt to insert Linux paths without sending. The CLI may ask permission to read them.</p>
      <p>With shell access, choose <strong>host-meeting</strong>, <strong>review-meeting</strong> or <strong>co-work</strong> in Skills.</p>
      {cli === 'copilot'
        ? <p>To join, type <strong>join meeting K7QF</strong> using the host’s meeting ID.</p>
        : <p>To join, ask the CLI to run <code>sh "$COPILOT_DESKTOP_MEETING_HELPER" join K7QF</code> with the host’s ID. Confirm in Desktop.</p>}
      <h4>Browser and terminal helpers</h4>
      {cli !== 'copilot' ? <p>These helpers require Copilot CLI with shell access in WSL.</p>
        : tools === 'restricted' ? <p>This session is restricted. Start a regular Copilot session with shell access to enable the helpers.</p>
        : tools !== 'ready' ? <p>Helpers disconnected. Restart this Copilot session to reconnect. If that fails, check the launch log.</p>
        : <>
          <p>Open a <strong>WSL terminal</strong> in this session. Choose <strong>Connect</strong> or <strong>Reconnect</strong> if shown.
            Ask Copilot to “Run <code>ls -A</code> in my session terminal and read back the result.”</p>
          <p>If several panes are open, name the tab or split. Shared workspace and SSH terminals are excluded.</p>
          <p>Open the web app in Browser, then ask Copilot to inspect the page or run a UI test.</p>
        </>}
      {cli === 'copilot' && <p>⟳ Keep going and scheduled prompts require the verified CLI version, shell access and a connected helper for this conversation.</p>}
      <h4>Unavailable in WSL</h4>
      <p>These features rely on Windows files or helpers. Use a supported CLI in a local Windows project.</p>
      <ul>
        <li><strong>Chat</strong> with reviewers</li>
        <li>Manage skill packs</li>
        {cli === 'copilot' && <>
          <li><DesktopControlIcon /> Desktop control (requires permission in Settings)</li>
        </>}
        {!detached && (cli === 'copilot' || isSideChatOtherCli(cli)) && <li><SideChatIcon /> Fork into side chat</li>}
        {cli === 'codex' && <li><strong>Allow terminal</strong> gives Codex access to local terminals. In WSL it shows <strong>Terminal off</strong>.</li>}
      </ul>
    </div>
  </>
}
