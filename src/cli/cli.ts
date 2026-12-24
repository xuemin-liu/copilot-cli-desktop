#!/usr/bin/env node
import { closeSync, openSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { recordHolderAlive } from './process-identity.js'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDaemonAlive, parseLogTail, sendControl } from './control-client.js'
import { browserCommand } from './browser-control.js'
import { terminalCommand } from './terminal-control.js'
import {
  ensureCliDirectories,
  acquireControllerLock,
  getCliPaths,
  isProcessAlive,
  readDaemonState,
  removeDaemonState,
  releaseControllerLock,
  type DaemonState,
  type PublicDaemonState,
} from './runtime-state.js'
import { parseStartArguments } from './start-arguments.js'
import { buildProgrammaticCopilotArgs, parseProgrammaticRunArguments } from './run-arguments.js'
import { resolveCopilotBinary, withCopilotPathAdditions } from '../main/resolve-copilot.js'
import { secretEnvArgs } from '../main/secure-credentials.js'
import { discoverCopilotCapabilities, EMPTY_COPILOT_CAPABILITIES } from '../main/copilot-command.js'
import { assertPermissionPresetSupported, needsToolAllowlistProbe, permissionCompatibilityWarning } from '../main/permission-presets.js'
import { startProcessWatchdog } from '../main/process-tree.js'

const paths = getCliPaths()
const daemonEntry = fileURLToPath(new URL('./daemon.js', import.meta.url))

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}

function printState(state: PublicDaemonState): void {
  console.log(`Status:    ${state.status}`)
  console.log(`Workspace: ${state.workspace}`)
  console.log(`PID:       ${state.pid}`)
  console.log(`Started:   ${state.startedAt}`)
  if (state.processId) console.log(`copilot PID: ${state.processId}`)
  if (state.error) console.log(`Error:     ${state.error}`)
  if (state.warning) console.log(`Warning:   ${state.warning}`)
}

async function getLiveState(): Promise<DaemonState | null> {
  const saved = await readDaemonState(paths)
  if (!saved) return null
  if (await isDaemonAlive(saved)) return saved
  // A process with that id that started after the state was written is another program that was given the same id
  // (after a restart of the computer, usually): the controller is gone and its state is stale.
  if (await recordHolderAlive(saved.pid, saved.startedAt)) {
    throw new Error(
      `Controller PID ${saved.pid} is still running but its control API did not respond; preserved ${paths.statePath}`,
    )
  }
  await removeDaemonState(paths)
  return null
}

async function waitForStartup(timeoutMs = 60_000): Promise<DaemonState> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const saved = await readDaemonState(paths)
    if (saved) {
      if (saved.status === 'crashed') throw new Error(saved.error ?? 'copilot failed to start')
      if (!isProcessAlive(saved.pid)) {
        throw new Error(`Background controller PID ${saved.pid} exited during startup`)
      }
      if (await isDaemonAlive(saved)) {
        const current = await sendControl(saved, '/status')
        if (current.status === 'running') return { ...saved, ...current }
        if (current.status === 'crashed') throw new Error(current.error ?? 'copilot failed to start')
      }
      if (!isProcessAlive(saved.pid)) {
        throw new Error(`Background controller PID ${saved.pid} exited during startup`)
      }
    }
    await delay(250)
  }
  throw new Error('Timed out waiting for the background controller to start')
}

async function start(workspaceArgument: string | undefined, extraArgs: string[]): Promise<void> {
  const parsed = parseStartArguments(extraArgs, { allowWorkspace: false })
  const existing = await getLiveState()
  if (existing) {
    const current = await sendControl(existing, '/status')
    console.log('copilot is already controlled by this user.')
    printState(current)
    return
  }

  const workspace = resolve(workspaceArgument ?? process.cwd())
  if (!(await stat(workspace).then((info) => info.isDirectory(), () => false))) {
    throw new Error(`The workspace folder does not exist: ${workspace}`)
  }
  await ensureCliDirectories(paths)
  const lockToken = await acquireControllerLock(paths)

  try {
    const raced = await getLiveState()
    if (raced) {
      await releaseControllerLock(paths, lockToken, process.pid)
      const current = await sendControl(raced, '/status')
      console.log('copilot is already controlled by this user.')
      printState(current)
      return
    }

    const logHandle = openSync(paths.logPath, 'a', 0o600)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(process.execPath, [daemonEntry, workspace, ...parsed.normalizedOptionArgs], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logHandle, logHandle],
        env: { ...process.env, COPILOT_DESKTOP_LOCK_TOKEN: lockToken },
      })
    } finally {
      closeSync(logHandle)
    }
    const spawnFailure = new Promise<never>((_resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        void readDaemonState(paths).then((saved) => {
          if (saved && saved.pid === child.pid && saved.status === 'crashed' && saved.error) {
            reject(new Error(saved.error))
            return
          }
          reject(new Error(`Background controller exited during startup (code ${String(code)}, signal ${String(signal)})`))
        }, reject)
      })
    })
    child.unref()

    const running = await Promise.race([waitForStartup(), spawnFailure])
    console.log('copilot started in the background.')
    printState(running)
  } catch (error) {
    await releaseControllerLock(paths, lockToken, process.pid)
    throw error
  }
}

async function status(asJson: boolean): Promise<void> {
  const saved = await getLiveState()
  if (!saved) {
    if (asJson) console.log(JSON.stringify({ status: 'stopped' }))
    else console.log('copilot is stopped.')
    return
  }
  const current = await sendControl(saved, '/status')
  if (asJson) console.log(JSON.stringify(current))
  else printState(current)
}

async function stop(): Promise<void> {
  const saved = await getLiveState()
  if (!saved) {
    console.log('copilot is already stopped.')
    return
  }
  await sendControl(saved, '/stop', 'POST', 15_000)
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && isProcessAlive(saved.pid)) await delay(200)
  if (isProcessAlive(saved.pid)) {
    throw new Error(`Controller PID ${saved.pid} did not stop within 15 seconds`)
  }

  const cleanupToken = await acquireControllerLock(paths)
  try {
    const remaining = await readDaemonState(paths)
    if (remaining && remaining.pid !== saved.pid) {
      throw new Error(`A new controller started while PID ${saved.pid} was stopping`)
    }
    if (remaining) await removeDaemonState(paths)
  } finally {
    await releaseControllerLock(paths, cleanupToken, process.pid)
  }
  console.log('copilot stopped.')
}

async function restart(): Promise<void> {
  const saved = await getLiveState()
  if (!saved) throw new Error('copilot is stopped. Run `copilot-desktop start` first.')
  const current = await sendControl(saved, '/restart', 'POST', 60_000)
  if (current.status !== 'running') throw new Error(current.error ?? 'copilot failed to restart')
  console.log('copilot restarted.')
  printState(current)
}

async function remoteLogs(tail: number): Promise<void> {
  const saved = await getLiveState()
  if (saved) {
    const current = await sendControl(saved, `/logs?tail=${tail}`)
    for (const line of (current.logs ?? []).slice(-tail)) console.log(line)
    return
  }
  try {
    const contents = await readFile(paths.logPath, 'utf8')
    console.log(contents.trimEnd().split(/\r?\n/).slice(-tail).join('\n'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log('No controller log exists yet.')
      return
    }
    throw error
  }
}

async function runProgrammatic(rawArgs: string[]): Promise<void> {
  const options = parseProgrammaticRunArguments(rawArgs)
  const workspace = resolve(options.workspace ?? process.cwd())
  const resolution = await resolveCopilotBinary()
  if (resolution.version === null) throw new Error(resolution.error ?? 'Copilot CLI is not installed')
  const capabilities = needsToolAllowlistProbe(options.preset)
    ? await discoverCopilotCapabilities(resolution)
    : EMPTY_COPILOT_CAPABILITIES
  assertPermissionPresetSupported(options.preset, capabilities)
  const compatibilityWarning = permissionCompatibilityWarning(options.preset, capabilities)
  if (compatibilityWarning) console.warn(`Warning: ${compatibilityWarning}`)
  const environment = withCopilotPathAdditions(process.env, resolution.pathAdditions)
  const args = [
    ...resolution.prefixArgs,
    ...buildProgrammaticCopilotArgs(options, workspace, capabilities),
    ...secretEnvArgs(environment),
  ]
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(resolution.command, args, {
      cwd: workspace,
      env: environment,
      stdio: 'inherit',
      windowsHide: false,
    })
    // It stays in the terminal's process group, so Ctrl+C still reaches it.
    const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
    child.once('error', (error) => {
      watchdog?.release()
      reject(error)
    })
    child.once('exit', (code, signal) => {
      watchdog?.release()
      if (code === 0) resolveRun()
      else reject(new Error(`copilot run failed (code ${String(code)}, signal ${String(signal ?? 'none')})`))
    })
  })
}

function help(): void {
  console.log(`copilot-cli-desktop background CLI

Usage:
  copilot-desktop start [workspace] [--preset default|read-only|trusted-directory|full-auto|full-access]
                                     [--resume-mode new|auto-resume|continue|picker]
                                     [--session-id ID]
  copilot-desktop status [--json]
  copilot-desktop run [workspace] --prompt TEXT [--preset PRESET]
                      [--model MODEL] [--agent AGENT]
                      [--output-format text|json] [--silent]
                      [--autopilot] [--max-ai-credits N] [--share PATH]
  copilot-desktop restart
  copilot-desktop logs [--tail N]  (default 80, range 1-10000)
                      Up to 500 live lines including an unfinished prompt, or 10000 from the stopped log.
  copilot-desktop stop
  copilot-desktop terminal list|read <id> [cursor]|interrupt <id>|close <id>
  copilot-desktop terminal request <absolute-request.json>
  copilot-desktop browser status|console|network
  copilot-desktop browser request <id>
  copilot-desktop browser tabs|select <page-id>|frames [page-id]
  copilot-desktop browser snapshot [page-id] [frame-id] [offset]
  copilot-desktop browser screenshot <page-id> [new-output.png]
  copilot-desktop browser responses [page-id]|response <body-id>
  copilot-desktop browser scroll <page-id> <frame-id> <pixels> [snapshot-id node-id]
  copilot-desktop browser activate <page-id> <frame-id> <snapshot-id> <node-id>
  copilot-desktop browser test-targets [frame-id]
  copilot-desktop browser window <page-id> <pop-out|return>
  copilot-desktop browser recordings|recording <recording-id>
  copilot-desktop browser test <absolute-plan.json> [new-absolute-report.json]

The controller runs in the background and binds its private control API to
127.0.0.1 only, with a random bearer token. One controller is supported per
Windows user. This is an unofficial wrapper; it is not affiliated with GitHub
or Microsoft. The background controller runs copilot without a real
interactive terminal attached (see src/main/child-process-pty-backend.ts) —
for full interactive TUI use the desktop app's session tabs instead.`)
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2)
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs
  const command = args[0] ?? 'help'
  switch (command) {
    case 'start': {
      const parsed = parseStartArguments(args.slice(1))
      await start(parsed.workspace, parsed.normalizedOptionArgs)
      break
    }
    case 'status': await status(args.includes('--json')); break
    case 'run': await runProgrammatic(args.slice(1)); break
    case 'browser': console.log(JSON.stringify(await browserCommand(args.slice(1)), null, 2)); break
    case 'terminal': console.log(JSON.stringify(await terminalCommand(args.slice(1)), null, 2)); break
    case 'stop': await stop(); break
    case 'restart': await restart(); break
    case 'logs': {
      const requested = args.length === 1 ? 80
        : args[1] === '--tail' && args.length === 3 ? parseLogTail(args[2]!) : null
      if (requested === null) {
        throw new Error('--tail must be an integer between 1 and 10000')
      }
      await remoteLogs(requested)
      break
    }
    case 'help':
    case '--help':
    case '-h': help(); break
    default: throw new Error(`Unknown command: ${command}. Run copilot-desktop --help.`)
  }
}

void main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
  console.error(`Log: ${paths.logPath}`)
  process.exitCode = 1
})
