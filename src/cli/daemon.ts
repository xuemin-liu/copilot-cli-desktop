import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { appendBoundedLog } from '../main/log-retention.js'
import { spawnChildProcessPty } from '../main/child-process-pty-backend.js'
import { discoverCopilotCapabilities, EMPTY_COPILOT_CAPABILITIES, type CopilotCapabilities } from '../main/copilot-command.js'
import {
  assertPermissionPresetSupported,
  buildPermissionArgs,
  needsToolAllowlistProbe,
  permissionCompatibilityWarning,
  type PermissionPreset,
} from '../main/permission-presets.js'
import { PtySession, type PtySessionExit } from '../main/pty-session.js'
import { resolveCopilotBinary, withCopilotPathAdditions } from '../main/resolve-copilot.js'
import { buildResumeArgs, type ResumeMode } from '../main/resume-args.js'
import { secretEnvArgs } from '../main/secure-credentials.js'
import type { CopilotResolution } from '../main/types.js'
import {
  ensureCliDirectories,
  constantTimeTokenEqual,
  claimControllerLock,
  getCliPaths,
  releaseControllerLock,
  removeDaemonState,
  toPublicState,
  writeDaemonState,
  type DaemonState,
} from './runtime-state.js'
import { parseLogTail } from './control-client.js'
import { DaemonStateStore, type DaemonUpdate } from './daemon-state.js'
import { parseStartArguments } from './start-arguments.js'

const paths = getCliPaths()
const workspace = resolve(process.argv[2] ?? process.cwd())
const parsedStart = parseStartArguments(process.argv.slice(3), { allowWorkspace: false })
const preset: PermissionPreset = parsedStart.preset
const resumeMode: ResumeMode = parsedStart.resumeMode
const lastSessionId = parsedStart.sessionId

const lockToken: string = process.env.COPILOT_DESKTOP_LOCK_TOKEN ?? ''
if (!lockToken) throw new Error('The controller startup lock token is missing')
delete process.env.COPILOT_DESKTOP_LOCK_TOKEN
const token = randomBytes(32).toString('hex')
let session: PtySession | null = null
let state: DaemonStateStore | null = null
let shuttingDown = false
let stoppingRequested = false
let controllerLockClaimed = false
let mutationQueue = Promise.resolve()
let copilotResolution: CopilotResolution | null = null
let copilotCapabilities: CopilotCapabilities = { ...EMPTY_COPILOT_CAPABILITIES }
let logWriteQueue: Promise<void> = Promise.resolve()

function log(message: string): Promise<void> {
  const operation = logWriteQueue.then(() => appendBoundedLog(paths.logPath, `[${new Date().toISOString()}] ${message}\n`))
  logWriteQueue = operation.catch(() => undefined)
  return operation
}

function controllerState(): DaemonStateStore {
  if (!state) throw new Error('Controller state is not initialized')
  return state
}

function updateState(patch: DaemonUpdate): Promise<void> {
  return controllerState().update(patch)
}

function currentState(): DaemonState {
  return controllerState().current
}

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(operation)
  mutationQueue = result.then(() => undefined, () => undefined)
  return result
}

function writeJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(`${JSON.stringify(body)}\n`)
}

function authorized(request: IncomingMessage): boolean {
  const supplied = request.headers.authorization
  return typeof supplied === 'string'
    && supplied.startsWith('Bearer ')
    && constantTimeTokenEqual(supplied.slice('Bearer '.length), token)
}

function createSession(): PtySession {
  const resolution = copilotResolution
  if (!resolution || resolution.version === null) throw new Error('The copilot CLI has not been resolved')
  const args = [
    ...resolution.prefixArgs,
    ...buildResumeArgs({ mode: resumeMode, lastSessionId }),
    ...buildPermissionArgs(preset, workspace, copilotCapabilities),
    // The daemon has no vault of its own — it inherits process.env from
    // whatever launched `copilot-desktop` — but PtySession still merges
    // that env into the Copilot session, so any ambient GH_TOKEN/provider
    // credential needs the same tool-descendant isolation the desktop app
    // applies for vault-sourced ones.
    ...secretEnvArgs(process.env),
  ]
  const instance = new PtySession({
    file: resolution.command,
    args,
    cwd: workspace,
    env: withCopilotPathAdditions(process.env, resolution.pathAdditions),
    spawnPty: spawnChildProcessPty,
  })
  instance.on('log', (line: string) => void log(line).catch(() => undefined))
  instance.on('exit', (exit: PtySessionExit) => {
    if (shuttingDown || stoppingRequested || exit.expected) return
    void updateState({
      status: 'crashed',
      processId: null,
      error: `copilot exited unexpectedly (code ${exit.exitCode}, signal ${String(exit.signal ?? 'none')})`,
    }).catch(() => undefined)
  })
  return instance
}

async function startSession(status: 'starting' | 'restarting', instance: PtySession): Promise<void> {
  const active = () => session === instance && !stoppingRequested && !shuttingDown
  if (!active()) return
  const store = controllerState()
  await store.update({ status, processId: null, error: null })
  const starting = store.current
  if (!active() || starting.status !== status) return
  const stillStarting = () => active() && store.current === starting
  try {
    await instance.start()
    if (!stillStarting()) return
    // "Started" means there is a process. One that ended already has been, or is about to be, recorded by its exit.
    const processId = instance.processId
    if (processId === null) {
      if (instance.status === 'running') throw new Error('copilot did not start')
      return
    }
    const published = await store.publishRunning(processId, () => active() && instance.processId === processId)
    if (!published) return
    // A log that cannot be written does not make a running Copilot a crashed one.
    await log(`copilot started for ${workspace} (pid ${processId})`).catch(() => undefined)
  } catch (error) {
    if (!stillStarting()) return
    const message = error instanceof Error ? error.message : String(error)
    // A failed state write can leave a live child behind after a successful spawn.
    if (instance.processId !== null) {
      try {
        await instance.stop()
      } catch (stopError) {
        await log(`Failed to stop copilot: ${String(stopError)}`).catch(() => undefined)
      }
      if (!stillStarting()) return
    }
    await store.update({ status: 'crashed', processId: null, error: message })
    await log(`copilot failed to start: ${message}`).catch(() => undefined)
  }
}

async function restartSession(): Promise<void> {
  if (stoppingRequested) return
  await updateState({ status: 'restarting', processId: null, error: null })
  try {
    const previous = session
    if (!previous) throw new Error('No session is initialized')
    await previous.stop()
    previous.removeAllListeners()
    if (stoppingRequested) return
    const replacement = createSession()
    session = replacement
    await startSession('restarting', replacement)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await updateState({ status: 'crashed', processId: null, error: `Restart failed and can be retried: ${message}` })
    throw error
  }
}

const server = createServer((request, response) => {
  void (async () => {
    if (!authorized(request)) {
      writeJson(response, 401, { message: 'Unauthorized' })
      return
    }

    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && requestUrl.pathname === '/status') {
      writeJson(response, 200, toPublicState(currentState()))
      return
    }

    if (request.method === 'GET' && requestUrl.pathname === '/logs') {
      const counts = requestUrl.searchParams.getAll('tail')
      const tail = counts.length === 0 ? 200 : counts.length === 1 ? parseLogTail(counts[0]!) : null
      if (tail === null) {
        writeJson(response, 400, { message: 'Invalid log line count' })
        return
      }
      writeJson(response, 200, { ...toPublicState(currentState()), logs: session?.recentLogLines(tail) ?? [] })
      return
    }

    if (request.method === 'POST' && requestUrl.pathname === '/restart') {
      if (stoppingRequested) {
        writeJson(response, 409, { message: 'The controller is stopping' })
        return
      }
      await enqueueMutation(restartSession)
      if (stoppingRequested) {
        writeJson(response, 409, { message: 'The controller is stopping' })
        return
      }
      const latest = currentState()
      writeJson(response, latest.status === 'running' ? 200 : 500, toPublicState(latest))
      return
    }

    if (request.method === 'POST' && requestUrl.pathname === '/stop') {
      if (stoppingRequested) {
        writeJson(response, 202, toPublicState(currentState()))
        return
      }
      const activeSession = session
      stoppingRequested = true
      if (!activeSession) {
        try {
          await enqueueMutation(async () => {
            await updateState({ status: 'stopping', processId: null, error: null })
          })
        } catch (error) {
          stoppingRequested = false
          throw error
        }
        writeJson(response, 202, toPublicState(currentState()))
        setImmediate(() => void shutdown(0))
        return
      }
      const cancellation = activeSession.stop().then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      try {
        await enqueueMutation(async () => {
          const result = await cancellation
          if (!result.ok) throw result.error
          await updateState({ status: 'stopping', processId: null, error: null })
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          await updateState({ status: 'crashed', processId: null, error: `Stop failed and can be retried: ${message}` })
        } finally {
          stoppingRequested = false
        }
        throw error
      }
      writeJson(response, 202, toPublicState(currentState()))
      setImmediate(() => void shutdown(0))
      return
    }

    writeJson(response, 404, { message: 'Not found' })
  })().catch((error: unknown) => {
    writeJson(response, 500, { message: error instanceof Error ? error.message : String(error) })
  })
})

async function shutdown(exitCode: number, failure?: unknown): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  stoppingRequested = true
  const failed = failure !== undefined
  const failureMessage = !failed ? null : failure instanceof Error ? failure.message : String(failure)
  const cleanupErrors: string[] = []
  let sessionStopped = true

  if (state) {
    try {
      await updateState({ status: failed ? 'crashed' : 'stopping', processId: null, error: failureMessage })
    } catch (error) {
      cleanupErrors.push(`state update: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (session) {
    try {
      await session.stop()
    } catch (error) {
      sessionStopped = false
      cleanupErrors.push(`session stop: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (controllerLockClaimed) {
    try {
      const released = await releaseControllerLock(paths, lockToken, process.pid)
      if (!released) cleanupErrors.push('lock release: controller lock ownership changed')
      controllerLockClaimed = false
    } catch (error) {
      cleanupErrors.push(`lock release: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (!failed && sessionStopped) {
    try {
      await removeDaemonState(paths)
    } catch (error) {
      cleanupErrors.push(`state removal: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    if (server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  } catch (error) {
    cleanupErrors.push(`control server close: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (cleanupErrors.length > 0) {
    await log(`Shutdown errors: ${cleanupErrors.join('; ')}`).catch(() => undefined)
    exitCode = 1
  }
  process.exit(exitCode)
}

process.once('SIGINT', () => void shutdown(0))
process.once('SIGTERM', () => void shutdown(0))
process.once('uncaughtException', (error) => {
  void log(`Uncaught exception: ${error.stack ?? error.message}`)
    .catch(() => undefined)
    .finally(() => void shutdown(1, error))
})
process.once('unhandledRejection', (error) => {
  void log(`Unhandled rejection: ${String(error)}`)
    .catch(() => undefined)
    .finally(() => void shutdown(1, error))
})

async function initialize(): Promise<void> {
  await ensureCliDirectories(paths)
  await claimControllerLock(paths, lockToken)
  controllerLockClaimed = true

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })

  const address = server.address() as AddressInfo
  state = new DaemonStateStore({
    version: 1,
    pid: process.pid,
    controlPort: address.port,
    token,
    workspace,
    processId: null,
    status: 'starting',
    startedAt: new Date().toISOString(),
    error: null,
    warning: null,
  }, snapshot => writeDaemonState(paths, snapshot))
  await updateState({})
  await log(`Controller started (PID ${process.pid}) for ${workspace}`)
  if (stoppingRequested) return
  const resolution = await resolveCopilotBinary()
  if (stoppingRequested) return
  if (resolution.version === null) throw new Error(resolution.error ?? 'The copilot CLI could not be resolved')
  copilotResolution = resolution
  copilotCapabilities = needsToolAllowlistProbe(preset)
    ? await discoverCopilotCapabilities(resolution)
    : { ...EMPTY_COPILOT_CAPABILITIES }
  if (stoppingRequested) return
  // Before anything is started: a probe that failed says nothing about the CLI, so Restricted mode is refused.
  assertPermissionPresetSupported(preset, copilotCapabilities)
  const compatibilityWarning = permissionCompatibilityWarning(preset, copilotCapabilities)
  if (compatibilityWarning) {
    if (stoppingRequested) return
    await updateState({ warning: compatibilityWarning })
    await log(`Warning: ${compatibilityWarning}`)
  }
  if (stoppingRequested) return
  const instance = createSession()
  session = instance
  await enqueueMutation(() => startSession('starting', instance))
}

void initialize().catch((error: unknown) => {
  if (stoppingRequested || shuttingDown) return
  void log(`Controller initialization failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    .catch(() => undefined)
    .finally(() => void shutdown(1, error))
})
