import { createServer, type IncomingMessage, type Server } from 'node:http'

export class DesktopControlError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

const MAX_BODY = 64 * 1024

interface DesktopCommands {
  tokenTab(authorization: string): string | null
  handle(tabId: string, command: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
}

/** Shared transport only. The controllers own credentials, grants and concurrency. */
export class DesktopEndpoint {
  private server: Server | null = null
  private serverStart: Promise<number> | null = null

  constructor(private readonly controller: DesktopCommands, private readonly log: (message: string) => void) {}

  async dispose(): Promise<void> {
    await this.serverStart?.catch(() => {})
    const server = this.server
    this.server = null
    this.serverStart = null
    if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  }

  start(): Promise<number> {
    if (this.serverStart) return this.serverStart
    this.serverStart = new Promise<number>((resolve, reject) => {
      const server = createServer((request, response) => { void this.serve(server, request, response).catch(() => response.destroy()) })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        this.server = server
        resolve((server.address() as { port: number }).port)
      })
    }).catch(error => { this.serverStart = null; throw error })
    return this.serverStart
  }

  private async serve(server: Server, request: IncomingMessage, response: import('node:http').ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      if (response.headersSent || response.destroyed) return
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    const port = (server.address() as { port: number } | null)?.port
    // No CORS; refuse browser-originated requests and DNS rebinding before authenticating.
    if (request.headers.origin || request.headers.host !== `127.0.0.1:${port}`) { send(403, { message: 'Forbidden' }); return }
    const tabId = this.controller.tokenTab(request.headers.authorization ?? '')
    if (!tabId) { send(401, { message: 'Desktop control is off for this session, or the request is not authorized.' }); return }
    const match = /^\/desktop\/([a-z]+)$/.exec(request.url ?? '')
    if (!match) { send(404, { message: 'Unknown desktop route' }); return }
    if (request.method !== 'POST') { send(405, { message: 'Desktop commands use POST.' }); return }
    if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) { send(415, { message: 'Desktop commands use JSON.' }); return }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY) { send(413, { message: 'Request too large.' }); return }
      chunks.push(chunk as Buffer)
    }
    let body: unknown
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} }
    catch { send(400, { message: 'Invalid JSON.' }); return }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { send(400, { message: 'Invalid request.' }); return }
    const client = new AbortController()
    response.once('close', () => client.abort())
    if (response.destroyed) return
    try {
      if (this.controller.tokenTab(request.headers.authorization ?? '') !== tabId) throw new DesktopControlError('Desktop control authorization changed.', 401)
      send(200, await this.controller.handle(tabId, match[1]!, body as Record<string, unknown>, client.signal))
    } catch (error) {
      if (error instanceof DesktopControlError) send(error.status, { message: error.message })
      else {
        this.log(`Desktop control failed: ${String(error)}`)
        send(500, { message: error instanceof Error ? error.message : 'Desktop control failed.' })
      }
    }
  }
}
