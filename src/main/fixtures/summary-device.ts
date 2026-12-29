import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { runProbe } from '../background-exec.js'
import type { CloseSummaryLaunch } from '../session-close-summary.js'

type Summary = typeof import('../session-close-summary.js')
type Response = 'skip' | 'absent' | 'present' | 'error'
type Device = { run?: typeof runProbe }

// Only this instance's direct registry check gets a fixture. Other imports, including
// the subprocess and RPC implementations used by this instance, keep their real probes.
async function loadSummary(): Promise<{ summary: Summary; device: Device }> {
  if (process.platform !== 'win32') return { summary: await import('../session-close-summary.js'), device: {} }
  const key = randomUUID()
  const entry = new URL(`../session-close-summary.js?device=${key}`, import.meta.url).href
  const stub = `data:text/javascript,export const device = {}; export const runProbe = (...args) => device.run(...args)#${key}`
  const { device } = await import(stub)
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === entry && specifier === './background-exec.js'
        ? { url: stub, shortCircuit: true } : next(specifier, context)
    },
  })
  try {
    return { summary: await import(entry), device }
  } finally {
    hook.deregister()
  }
}

export async function summaryDevice(home: string, id: string) {
  const { summary, device } = await loadSummary()
  let registry: { file: string; args: string[] } | undefined
  const system = { ProgramData: join(home, 'data'), ProgramW6432: join(home, 'programs'), ProgramFiles: join(home, 'files') }
  const isolated = (launch: CloseSummaryLaunch) => ({ ...launch, env: { ...launch.env, ...system } })

  async function check<T>(response: Response, request: () => Promise<T>): Promise<T> {
    assert.equal(device.run, undefined)
    let calls = 0
    let invalid: unknown
    device.run = async (file, args, options) => {
      calls++
      try {
        assert.notEqual(response, 'skip')
        assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
        assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
        assert.equal(args.length, 4)
        assert.ok(args[3]!.includes("'HKLM:\\Software\\Policies\\GitHub\\Copilot'"))
        assert.ok(args[3]!.includes("'HKLM:\\Software\\Policies\\GitHubCopilot'"))
        assert.equal(options.windowsHide, true)
        assert.equal(options.timeout, 3000)
        assert.ok(options.signal instanceof AbortSignal)
      } catch (error) {
        invalid = error
        throw error
      }
      options.signal.throwIfAborted()
      registry = { file, args: [...args] }
      if (response === 'error') throw new Error('Fixture registry probe failed')
      return { stdout: response + '\r\n', stderr: '' }
    }
    try {
      return await request()
    } finally {
      delete device.run
      // Copilot intentionally converts probe errors into a local preview.
      if (invalid) throw invalid
      assert.equal(calls, process.platform === 'win32' && response !== 'skip' ? 1 : 0, `registry calls for ${response}`)
    }
  }

  return {
    async verifyRegistryCommand() {
      // Check the real read-only command once, outside the worker deadlines. Either policy state is valid.
      assert.ok(registry)
      const { stdout, stderr } = await runProbe(registry.file, registry.args, {
        env: process.env, windowsHide: true, timeout: 30_000,
      })
      assert.equal(stderr.trim(), '')
      assert.match(stdout.trim(), /^(absent|present)$/)
    },
    close(launch: CloseSummaryLaunch, signal: AbortSignal, response: Response = 'absent') {
      return check(response, () => summary.generateCloseSummary('copilot', id, isolated(launch), signal))
    },
    title(launch: CloseSummaryLaunch, signal: AbortSignal, response: Response = 'absent') {
      return check(response, () => summary.generateSessionTitle('copilot', id, isolated(launch), signal))
    },
  }
}
