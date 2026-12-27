import type { FolderChangesDeps } from './meeting-folder-changes.js'
import { scanRepoConfig } from './git-trust.js'
import { parseTerminalPullUrl } from './terminal-pr-preview-types.js'
import { githubToken, readTerminalPullPreview, readTerminalPulls, terminalPullWorkspace } from './terminal-pr-preview.js'
import { nativeProgram } from './wsl-linux-session.js'
import type { WslRequest } from './wsl-protocol.js'

type Read = Extract<WslRequest, { op: 'terminal-pr-origin' | 'terminal-pr-list' | 'terminal-pr-detail' }>

async function linuxToken(cwd: string, signal: AbortSignal) {
  const gh = await nativeProgram('gh', process.env)
  return gh ? githubToken(cwd, signal, gh) : null
}

/** Workspace worker only. Subscribe to cancellation before the first asynchronous root or trust check. */
export class LinuxTerminalPulls {
  private readonly requests = new Map<string, AbortController>()

  cancel(key: string): null {
    this.requests.get(key)?.abort()
    return null
  }

  close(): void {
    for (const request of this.requests.values()) request.abort()
  }

  async read(root: string, request: Read, runtime: (signal: AbortSignal) => Promise<FolderChangesDeps | null>) {
    if (this.requests.has(request.key)) throw new Error('Duplicate PR request')
    const controller = new AbortController()
    const { signal } = controller
    this.requests.set(request.key, controller)
    try {
      const deps = await runtime(signal)
      const workspace = await terminalPullWorkspace(root, undefined, signal, async () => {
        if (!deps) return null
        const scan = await scanRepoConfig(deps.runner, root, signal, deps.trust).catch(() => null)
        if (!scan) return null
        if (scan.items.length && !await deps.trust.isTrusted(root, scan.hash)) return null
        return deps.runner
      }, { originOnly: request.op !== 'terminal-pr-list' })
      const origin = workspace?.repository ?? null
      if (request.op === 'terminal-pr-origin') return origin
      const current = () => !signal.aborted
      if (request.op === 'terminal-pr-list') return await readTerminalPulls(workspace, request.page, '/', signal, current, linuxToken)
      // Desktop has just authorized this exact URL, including a prompt if the origin is unknown or different.
      const target = parseTerminalPullUrl(request.url)
      if (!target || (request.expectedOrigin !== undefined && origin !== request.expectedOrigin)) return { kind: 'cancelled' }
      return await readTerminalPullPreview(target, '/', signal, current, linuxToken)
    } catch (error) {
      if (!signal.aborted) throw error
      if (request.op === 'terminal-pr-origin') return null
      return request.op === 'terminal-pr-list' ? { kind: 'cancelled', workspace: null } : { kind: 'cancelled' }
    } finally {
      this.requests.delete(request.key)
    }
  }
}
