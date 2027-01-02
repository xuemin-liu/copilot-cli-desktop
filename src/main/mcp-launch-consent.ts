import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { LaunchRefusal, type LaunchRequest } from './mcp-session-launch.js'
import { sessionCliLabel } from './session-cli.js'

const limits = {
  codex: 'Codex starts with a read-only shell sandbox and asks on request. Desktop disables MCP servers, apps, plugins and hooks for this launch.',
  copilot: 'Copilot starts in interactive mode with only its read and search tools enabled.',
  claude: 'Claude starts in plan mode with read and search tools and no MCP servers. Local hooks can still run.',
  antigravity: 'Antigravity starts in plan mode. Its configured tools, MCP servers and hooks can still run.',
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** All request values appear as inert text. The only two links are local decisions intercepted before navigation. */
export function consentPage(request: LaunchRequest, folder: string, nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Review Desktop session request</title>
<style>
  :root { color-scheme: light dark; font: 15px/1.45 system-ui, sans-serif; }
  body { margin: 0; padding: 20px 25px; overflow-wrap: anywhere }
  h1 { font-size: 20px; margin: 0 }
  h2 { font-size: 15px; margin-bottom: 6px }
  pre { background: color-mix(in srgb, CanvasText 7%, Canvas); font: 14px/1.5 monospace;
    white-space: pre-wrap; padding: 12px; border-radius: 6px; margin-top: 4px; unicode-bidi: plaintext }
  nav { display: flex; justify-content: flex-end; gap: 12px; margin-top: 18px }
  a { color: CanvasText; text-decoration: none; border: 1px solid GrayText; border-radius: 6px; padding: 8px 15px }
  a:last-child { color: white; background: #175eb7; border-color: #175eb7 }
  a:focus-visible { outline: 2px solid Highlight; outline-offset: 2px }
</style></head><body>
<h1>Allow a local program to start ${sessionCliLabel(request.cli)}?</h1>
<p><strong>The caller is unverified.</strong> Only allow this if you requested the task.
The CLI can access project data and send it to its provider using your account. Usage may incur charges.</p>
<h2>Project</h2><pre>${escapeHtml(folder)}</pre>
<p>${request.newWorktree ? 'Create a new branch and worktree from HEAD. Uncommitted edits are excluded.' : 'Use the project folder, including local changes.'}
${limits[request.cli]} These restrictions do not isolate the whole computer.</p>
<p>The prompt will be visible in process arguments. The caller and anyone with the private recovery key
can read the launch location, session ID, status and first final answer while the tab is running.</p>
<h2>Tab title</h2><pre>${escapeHtml(request.title)}</pre>
<h2>Prompt from the caller</h2><pre>${escapeHtml(request.prompt)}</pre>
<nav><a href="https://decision.invalid/${nonce}/deny">Don't allow</a><a href="https://decision.invalid/${nonce}/allow">Allow once</a></nav>
</body></html>`
}

/** Native message boxes can truncate multiline text. Use a scrollable, scriptless modal with no preload. */
export async function askLaunch(owner: BrowserWindow, request: LaunchRequest, folder: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  if (owner.isDestroyed() || !owner.isVisible() || owner.isMinimized())
    throw new LaunchRefusal('Show the Desktop window, then request a launch with a new request_id.')
  const nonce = randomUUID()
  const window = new BrowserWindow({
    parent: owner, modal: true, show: false, width: 640, height: 680, minWidth: 380, minHeight: 320, autoHideMenuBar: true,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false,
      devTools: false, partition: 'mcp-launch-consent', navigateOnDragDrop: false,
    },
  })
  return new Promise((resolve, reject) => {
    const contents = window.webContents
    let done = false
    const finish = (allowed: boolean, failure?: LaunchRefusal) => {
      if (done) return
      done = true
      signal.removeEventListener('abort', deny)
      owner.removeListener('closed', deny)
      if (!window.isDestroyed()) window.destroy()
      if (failure) reject(failure)
      else resolve(allowed)
    }
    const deny = () => finish(false)
    const failed = () => finish(false, new LaunchRefusal('Desktop could not display the launch request. Try again with a new request_id.'))
    signal.addEventListener('abort', deny, { once: true })
    owner.once('closed', deny)
    window.once('closed', deny)
    contents.once('render-process-gone', failed)
    contents.on('before-input-event', (_event, input) => { if (input.key === 'Escape') deny() })
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event, url) => {
      event.preventDefault()
      finish(window.isFocused() && !signal.aborted && !owner.isDestroyed() && url === 'https://decision.invalid/' + nonce + '/allow')
    })
    window.setMenu(null)
    void window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(consentPage(request, folder, nonce)))
      .then(() => { if (!done) window.show() }).catch(failed)
  })
}
