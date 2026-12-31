// The release check verifies a short launch. The opt-in check waits for the interactive prompt.
import { spawnNodePty } from '../src/main/node-pty-backend.js'
import { PtySession } from '../src/main/pty-session.js'
import { withCopilotPathAdditions } from '../src/main/resolve-copilot.js'
import { checkTerminal, describeFailure, SmokeFailure, inSmokeWorkspace, requireCli, resolveSmokeCli } from './smoke-checks.js'

async function main(): Promise<string> {
  const strict = requireCli(process.argv.slice(2))
  return inSmokeWorkspace(async (env, cwd) => {
    // PtySession merges process.env into its spawn options. Only change it in this disposable script.
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    const cli = await resolveSmokeCli(env, cwd, !strict)
    if (!cli) {
      if (strict) throw new SmokeFailure('A directly installed, usable Copilot CLI is required.')
      return 'Skipped. Copilot CLI not found or unusable.'
    }
    const session = new PtySession({
      file: cli.command, args: strict ? [...cli.prefixArgs, '--no-auto-update'] : [...cli.prefixArgs],
      cwd, env: withCopilotPathAdditions(env, cli.pathAdditions), spawnPty: spawnNodePty,
      screenCli: 'copilot', cols: 120, rows: 40,
    })
    await checkTerminal(session, strict)
    return cli.kind + (strict ? ' CLI reached an idle prompt and stopped.' : ' CLI started and stopped. Prompt was not checked.')
  })
}

main().then(
  result => { console.log('[smoke]', result); process.exit(0) },
  (error: unknown) => { console.error('[smoke]', describeFailure(error)); process.exit(1) },
)
