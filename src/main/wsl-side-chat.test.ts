import assert from 'node:assert/strict'
import test from 'node:test'
import { CODEX_SIDE_CHAT_ARGS, codexBuiltInMcpOffArgs } from './side-chat.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import { WslClient } from './wsl-client.js'
import type { WslRequest, WslResponse, WslSession } from './wsl-protocol.js'
import { prepareWslSession, type WslDiscoverySource } from './wsl-session.js'
import { assertWslSideChatCommand } from './wsl-side-chat.js'

const ID = '45e2a568-f602-49c7-952b-00ce0012cd89'
const SOURCE = '0f6167e4-2cab-4ec9-9d77-b69446966365'
const ROOT = '/home/u/repo.worktrees/feature'
const REFUSED = /could not verify the read-only restrictions/

type Case = { session: WslSession; program: string; args: string[] }
const session = (cli: WslSession['cli'], more: Partial<WslSession> = {}): WslSession => ({
  cli, title: 'Side', preset: 'read-only', launch: DEFAULT_SESSION_LAUNCH_CONFIG, resumeMode: 'auto-resume', id: ID, side: {}, ...more,
})
const CLAUDE = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config']
const CODEX = [...CODEX_SIDE_CHAT_ARGS, ...codexBuiltInMcpOffArgs()]
const COPILOT = ['--mouse=on', '--resume=' + ID, '-C', ROOT, '--no-remote', '--no-remote-export',
  '--available-tools=view,glob,grep,ask_user', '--mode=interactive']
const forked = session('claude', { side: { forkFrom: SOURCE } })

const accepted: Record<string, Case> = {
  copilot: { session: session('copilot'), program: '/usr/bin/copilot', args: COPILOT },
  'copilot with every option': { session: session('copilot'), program: '/usr/bin/copilot',
    args: [...COPILOT, '--context', 'long_context', '--max-ai-credits', '10', '--screen-reader'] },
  'copilot through gh': { session: session('copilot'), program: '/usr/bin/gh', args: ['copilot', '--', ...COPILOT] },
  'claude fork': { session: forked, program: '/usr/bin/claude', args: [...CLAUDE, '--resume', SOURCE, '--fork-session', '--session-id', ID] },
  'claude resume': { session: forked, program: '/usr/bin/claude', args: ['--model', 'opus', '--effort', 'high', ...CLAUDE, '--resume', ID] },
  'claude empty': { session: session('claude'), program: '/usr/bin/claude', args: [...CLAUDE, '--session-id', ID] },
  codex: { session: session('codex'), program: '/usr/bin/codex',
    args: ['--model', 'm', ...CODEX, '-c', 'mcp_servers.own-server.enabled=false', '--no-alt-screen', 'resume', ID] },
}
const check = ({ session: request, program, args }: Case, sessionId: string | null = ID) =>
  assertWslSideChatCommand(request, { program, args, sessionId }, ROOT)

test('Desktop accepts only the exact restricted command of each side chat CLI', () => {
  for (const [name, one] of Object.entries(accepted)) {
    assert.doesNotThrow(() => check(one), name)
    assert.throws(() => check(one, SOURCE), REFUSED, name + ' reporting another conversation')
    assert.throws(() => check({ ...one, session: { ...one.session, side: undefined } as unknown as WslSession }), REFUSED, name + ' without side')
    // Every extra or repeated word is refused, wherever it stands. So is a repeated option with its value.
    for (let at = 0; at <= one.args.length; at++) {
      for (let from = 0; from < one.args.length; from++) for (const length of [1, 2, 3]) {
        const again = one.args.slice(from, from + length)
        assert.throws(() => check({ ...one, args: [...one.args.slice(0, at), ...again, ...one.args.slice(at)] }), REFUSED, `${name}: ${again.join(' ')} again at ${at}`)
      }
      for (const extra of ['--allow-all-tools', '--yolo', '--dangerously-skip-permissions', '--continue', '--', 'do this', '--mode=autopilot', '']) {
        const args = [...one.args.slice(0, at), extra, ...one.args.slice(at)]
        // `gh copilot -- --` aside, nothing may be inserted.
        assert.throws(() => check({ ...one, args }), REFUSED, `${name}: ${JSON.stringify(extra)} at ${at}`)
      }
    }
  }
})

test('a side chat command that lost any restriction, or opens another conversation, is refused', () => {
  const without = (args: string[], ...drop: string[]) => args.filter(arg => !drop.includes(arg))
  const tampered: Record<string, [string, string[]][]> = {
    copilot: [
      ['no allowlist', without(COPILOT, '--available-tools=view,glob,grep,ask_user')],
      ['wider allowlist', COPILOT.map(a => a.startsWith('--available') ? a + ',bash' : a)],
      ['no mode', without(COPILOT, '--mode=interactive')],
      ['no conversation', without(COPILOT, '--resume=' + ID)],
      ['the source', COPILOT.map(a => a.startsWith('--resume') ? '--resume=' + SOURCE : a)],
      ['another folder', COPILOT.map(a => a === ROOT ? '/home/u/repo' : a)],
      ['gh words without gh', ['copilot', '--', ...COPILOT]],
      ['two different limits', [...COPILOT, '--max-ai-credits', '10', '--max-ai-credits', '99', '--screen-reader']],
    ],
    'copilot through gh': [['another gh command', ['api', '--', ...COPILOT]], ['no gh words', COPILOT]],
    'claude fork': [
      ['into the source itself', [...CLAUDE, '--resume', SOURCE]],
      ['not a fork', [...CLAUDE, '--resume', SOURCE, '--session-id', ID]],
      ['another source', [...CLAUDE, '--resume', ROOT, '--fork-session', '--session-id', ID]],
      ['empty although it copies', [...CLAUDE, '--session-id', ID]],
      ['no tools limit', ['--strict-mcp-config', '--resume', ID]],
      ['MCP servers', [...without(CLAUDE, '--strict-mcp-config'), '--resume', ID]],
      ['more tools', ['--tools', 'Read,Grep,Glob,Bash', '--strict-mcp-config', '--resume', ID]],
      ['a flag for a model', ['--model', '--add-dir', ...CLAUDE, '--resume', ID]],
    ],
    codex: [
      ...CODEX.map((_, i): [string, string[]] => ['without word ' + i, [...CODEX.slice(0, i), ...CODEX.slice(i + 1), 'resume', ID]]),
      ['writable', [...CODEX.map(a => a === 'read-only' ? 'workspace-write' : a), 'resume', ID]],
      ['asks', [...CODEX.map(a => a === 'never' ? 'on-request' : a), 'resume', ID]],
      ['server on', [...CODEX, '-c', 'mcp_servers.x.enabled=true', 'resume', ID]],
      ['built-in server again', [...CODEX, '-c', 'mcp_servers.codex_tui.enabled=false', 'resume', ID]],
      ['other setting', [...CODEX, '-c', 'sandbox_mode=danger-full-access', 'resume', ID]],
      ['config as effort', ['--config', 'sandbox_mode="danger-full-access"', ...CODEX, 'resume', ID]],
      ['the source', [...CODEX, 'resume', SOURCE]],
      ['a new conversation', CODEX],
    ],
  }
  for (const [name, cases] of Object.entries(tampered)) {
    for (const [what, args] of cases) assert.throws(() => check({ ...accepted[name]!, args }), REFUSED, `${name}: ${what}`)
  }
  assert.throws(() => check({ session: session('antigravity'), program: '/usr/bin/agy', args: ['--conversation', ID] }), REFUSED)
  // Where only a stored conversation may open, neither first form is.
  const stored = { ...forked, requireStored: true as const }
  assert.doesNotThrow(() => check({ ...accepted['claude resume']!, session: stored }))
  assert.throws(() => check({ ...accepted['claude fork']!, session: stored }), REFUSED)
  assert.throws(() => check({ ...accepted['claude empty']!, session: { ...session('claude'), requireStored: true } }), REFUSED)
})

test('a WSL side chat launch is checked before a PTY exists and asks for no additions', async () => {
  const guest = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: ROOT }
  const sent: WslRequest[] = []
  let args = CLAUDE.concat('--resume', ID)
  class FakeClient extends WslClient {
    override async call<T extends WslRequest>(request: T): Promise<WslResponse<T>> {
      sent.push(request)
      return { program: '/usr/bin/claude', args, sessionId: ID, version: '2', warning: null } as WslResponse<T>
    }
  }
  const client = new FakeClient('p', guest)
  const source: WslDiscoverySource = { current: () => client, existing: () => client, taken: () => [], claims: new Set() }
  const unwanted = (): never => { throw new Error('a side chat asked for more') }
  const bundle = { tools: '/nowhere', explicitOnly: false }
  // A command that passes goes on to the distribution, which this fixture does not have.
  await assert.rejects(prepareWslSession(client, forked, source, undefined, unwanted, bundle, unwanted), (error: Error) => !REFUSED.test(error.message))
  assert.deepEqual(sent, [{ op: 'launch', session: forked }], 'no skills are sent along')
  args = ['--resume', ID]
  await assert.rejects(prepareWslSession(client, forked, source), REFUSED)
  await assert.rejects(prepareWslSession(client, forked, source, undefined, undefined, undefined, undefined, async () => {}), /only opens its own/)
})
