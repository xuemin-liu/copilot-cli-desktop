import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { ToolWindow } from './components/ToolWindow.js'
import { dispatchPromptInsert } from './prompt-insert.js'

const container = document.getElementById('root')
if (!container) throw new Error('Missing #root element')
const root = createRoot(container)
window.copilotDesktop.onToolPromptRequest?.((requestId, tabId) => {
  const deadline = Date.now() + 2_500
  const routeToPane = (): void => {
    if (!dispatchPromptInsert(window, { tabId, requestId }) && Date.now() < deadline) setTimeout(routeToPane, 30)
  }
  routeToPane()
})
// The same page serves the main window, a session's own window and a tool tab's own window. Main says which tab a tool
// window shows; every other window gets null and runs the app.
void window.copilotDesktop.toolWindowState().then(
  tool => root.render(tool ? <ToolWindow initial={tool} /> : <App />),
  () => root.render(<App />),
)
