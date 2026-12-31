// Inspect the state entry without reading it, repairing it or contacting a running controller.
import { getCliPaths } from '../src/cli/runtime-state.js'
import { controllerPreflight, describeFailure, inSmokeWorkspace, resolveSmokeCli } from './smoke-checks.js'

async function main(): Promise<string> {
  return controllerPreflight(getCliPaths().statePath, () =>
    inSmokeWorkspace(async (env, cwd) => !!await resolveSmokeCli(env, cwd, false)),
  )
}

main().then(
  result => console.log('[cli-smoke]', result),
  (error: unknown) => { console.error('[cli-smoke]', describeFailure(error)); process.exitCode = 1 },
)
