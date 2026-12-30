import { GitFork, Info } from 'lucide-react'
import { useId, useState, type JSX } from 'react'
import { sessionCliLabel, type SessionCli } from '../../main/session-cli.js'
import { WSL_UPDATE_HELP } from '../../main/wsl-tools.js'
import { errorMessage } from '../errors.js'
import type { DesktopSessionTab } from '../../main/types.js'
import { isSideChatOtherCli } from '../../main/side-chat.js'
import { WORKFLOW_CLI_VERSION } from '../../main/workflow-capabilities.js'
import { BrowserIcon, DesktopControlIcon, GitBranchIcon, KeepGoingIcon, SideChatIcon } from './Icons.js'

interface WslSessionInfoProps {
  tab?: Pick<DesktopSessionTab, 'id' | 'status' | 'cliVersion' | 'wslCliCheck' | 'sideChat'>
  distro: string
  cli: SessionCli
  tools?: DesktopSessionTab['wslSessionTools']
  chat?: DesktopSessionTab['wslChat']
  /** Desktop launched the CLI with Allow all. */
  allowAll?: boolean
  /** This Codex did not take the session tools. */
  shellOnly?: boolean
  detached?: boolean
}

/** Side chats can check their Linux CLI, but do not have the regular session's tools. */
export function WslSessionInfo({ tab, ...features }: WslSessionInfoProps): JSX.Element {
  const { distro, cli } = features
  const id = useId()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string>()
  const live = tab?.status === 'running' || tab?.status === 'approval-needed'
  const check = live ? tab.wslCliCheck : undefined
  if (tab?.sideChat && !live) return <span className="side-chat-badge">WSL · {distro}</span>

  return <>
    <button type="button" className="wsl-info-toggle" popoverTarget={id}
      aria-label={`WSL · ${distro} ${tab?.sideChat ? 'CLI version' : 'toolbar features'}`} aria-expanded={open}
      title={`${tab?.sideChat ? 'CLI version' : 'Toolbar features'} in WSL · ${distro}`}>
      WSL<span> · {distro}</span><Info aria-hidden="true" size={14} />
    </button>
    <div id={id} className="wsl-toolbar-info" popover="auto" role="region" tabIndex={0}
      aria-labelledby={id + '-heading'} onToggle={event => setOpen(event.newState === 'open')}>
      <h3 id={id + '-heading'}>{sessionCliLabel(cli)} in {distro}</h3>
      {tab && <>
        {live && <p>Running {tab.cliVersion ?? 'version unknown'} · Installed {check?.version ?? 'version unknown'}</p>}
        {live && !check && <p>Restart this tab to reconnect for version checks.</p>}
        {check && <button className="wsl-recheck" type="button" disabled={check.checking} onClick={() => {
          setError(undefined)
          void window.copilotDesktop.recheckWslCli(tab.id).catch(cause => setError(errorMessage(cause)))
        }}>{check.checking ? 'Checking…' : 'Recheck Linux CLI'}</button>}
        {check && error && <p role="alert">{error}</p>}
        <p>{WSL_UPDATE_HELP[cli]} Use a terminal in {distro}. After an update, recheck and restart this tab.</p>
        <p>Choose <strong>Add workspace → WSL → Linux tools</strong> in the main window to check paths and capabilities.
          If nvm installed a new version, select its new bin directory.</p>
      </>}
      {!tab?.sideChat && <ToolbarFeatures {...features} />}
    </div>
  </>
}

function ToolbarFeatures({ distro, cli, tools, chat, allowAll = false, shellOnly = false, detached = false }: Omit<WslSessionInfoProps, 'tab'>): JSX.Element {
  const name = cli === 'copilot' ? 'Copilot' : sessionCliLabel(cli)
  return (
    <>
      {!detached && <p><strong>Show tabs</strong> and <strong>Hide tabs</strong> affect only the tools panel.
        In a narrow window, it fills the session area.</p>}
      <div className="wsl-toolbar-actions">
        {!detached && <span><GitBranchIcon /> Git</span>}
        <span><BrowserIcon /> {detached ? 'Show browser' : 'Browser'}</span>
        <span>Skills</span>
        <span>Attach files</span>
        {!detached && (cli === 'copilot' || isSideChatOtherCli(cli)) && <span><SideChatIcon /> Fork into side chat</span>}
        {!detached && cli === 'antigravity' && <span><GitFork size={16} aria-hidden="true" /> Fork into new tab</span>}
        <span><span aria-hidden="true">↻</span> Restart</span>
      </div>
      <p>Choose <strong>Skills → Manage skill packs</strong> for this CLI in {distro}.</p>
      <p>Use Attach files at an idle prompt to insert Linux paths without sending. The CLI may ask permission to read them.</p>
      <p>With shell access, choose <strong>host-meeting</strong>, <strong>review-meeting</strong> or <strong>co-work</strong> in Skills.</p>
      <h4>Chat and invitations</h4>
      {chat && 'target' in chat
        ? <p><strong>Chat</strong> uses your configured reviewers in {distro}. Install and sign in to those CLIs here.
          Open a trusted Linux Git root or worktree with a commit. Reviewers see committed files only.</p>
        : <p><strong>Chat</strong> · {chat?.problem ?? 'Start a regular session with shell access and a connected meeting helper.'}</p>}
      <p>The meeting helper keeps Chat tied to this launch. Restarting the tab ends the chat.</p>
      {cli === 'copilot'
        ? <p>After your first turn, leave the prompt empty and idle so a host can use <strong>Add session…</strong>.
          Direct invitations need Copilot CLI {WORKFLOW_CLI_VERSION} and a verified conversation. To join manually, type <strong>join meeting K7QF</strong> using the host’s meeting ID.</p>
        : <p>Leave the prompt empty and idle so a host can use <strong>Add session…</strong>. Desktop then sends one line to the conversation on screen.
          If {name} asks to run the meeting helper, allow it. To join manually, ask the CLI to run <code>sh "$COPILOT_DESKTOP_MEETING_HELPER" join K7QF</code> with the host’s ID. Confirm in Desktop.</p>}
      <h4>Browser and terminal helpers</h4>
      {tools === 'restricted' ? <p>This session is restricted. Start a regular {name} session {cli === 'copilot' ? 'with shell access'
        : cli === 'codex' ? 'with a writable sandbox' : 'outside plan mode'} to enable the helpers.</p>
        : tools !== 'ready' ? <p>Helpers disconnected. Restart this {name} session to reconnect. If that fails, check the launch log.</p>
        : <>
          <p>Open the web app in Browser, then ask {name} to {cli === 'copilot' || cli === 'codex' ? 'inspect the page or run a UI test.'
            : <>“Read <code>$COPILOT_DESKTOP_BROWSER_GUIDE</code> and inspect the page” or run a UI test.</>}</p>
          {!detached && !shellOnly && <p>In Git, choose <strong>Add notes</strong> or <strong>Explain all changes</strong> and {name} writes notes on the diff.</p>}
          <p>In Browser, <strong>Add to prompt</strong> takes page elements, console errors and recordings. <strong>Attach screenshot</strong> puts
            the page on the Windows clipboard and sends Alt+V. Wait for the image in the prompt before you press Enter.{cli === 'antigravity'
            && <> Antigravity asks for <code>wl-clipboard</code> in {distro} to read it.</>}</p>
          {cli !== 'copilot' && cli !== 'codex' && !allowAll
            ? <p>Session terminals need a {name} session launched with Desktop <strong>Allow all</strong>.</p>
            : <>
              {cli === 'codex' && !allowAll && <p>Choose <strong>Allow terminal</strong> to let Codex use this session’s WSL terminals in {distro}.
                It runs commands there outside its sandbox. Using /clear, /resume or /permissions in Codex keeps the access.
                Choose <strong>Revoke terminal</strong> or restart to end it.</p>}
              <p>Open a <strong>WSL terminal</strong> in this session. Choose <strong>Connect</strong> or <strong>Reconnect</strong> if shown.
                Ask {name} to “Run <code>ls -A</code> in my session terminal and read back the result.”</p>
              <p>If several panes are open, name the tab or split. Shared workspace and SSH terminals are excluded.</p>
            </>}
          {cli === 'codex' && shellOnly && <p>This Codex did not accept the session tools. Its shell sandbox blocks the helpers. Update Codex or
            check its MCP support, then restart the session.</p>}
          {cli === 'claude' && <p>The helpers are not supported with Claude Code’s shell sandbox (<code>/sandbox</code>).</p>}
          {cli === 'antigravity' && <p>The helpers are not supported with the <code>--sandbox</code> option of Antigravity.</p>}
        </>}
      {cli === 'copilot' && <p><KeepGoingIcon /> Keep going and scheduled prompts require the verified CLI version, shell access and a connected helper for this conversation.</p>}
      {cli === 'copilot' && <p><DesktopControlIcon /> Desktop control is off by default. Allow it in Settings and restart a Copilot session
        with shell access. Use the monitor button to manage Windows app approvals. Press Ctrl+Alt+Shift+X to stop.</p>}
      {cli === 'copilot' && <>
        <h4>Unavailable in WSL</h4>
        <p>For these features, use a supported CLI in a local Windows project.</p>
        <ul><li>Full-display screenshots</li></ul>
      </>}
    </>
  )
}
