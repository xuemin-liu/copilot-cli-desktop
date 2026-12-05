// Exercise the desktop-send protocol with a fresh interactive CLI, an isolated home and a loopback model.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { desktopNonceLine, KEEP_GOING_MARKER, newNonce } from '../dist/src/main/keep-going.js'
import { MeetingTurnReader } from '../dist/src/main/meeting-turns.js'
import { spawnNodePty } from '../dist/src/main/node-pty-backend.js'
import { PtySession } from '../dist/src/main/pty-session.js'
import { resolveCopilotBinary } from '../dist/src/main/resolve-copilot.js'
import { withoutSensitiveEnvironment } from '../dist/src/main/secure-credentials.js'
import { PromptDraft } from '../dist/src/main/session-name-sync.js'
import { dialogOnScreen, sessionTaskDecision, taskPasteSequence } from '../dist/src/main/session-task.js'
import { createCheckModelServer } from './check-model-server.mjs'

async function waitFor(probe, description, timeout = 60_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline; await delay(100)) {
    const value = await probe()
    if (value) return value
  }
  throw new Error(`Timed out waiting for ${description}.`)
}

const cli = await resolveCopilotBinary()
assert.ok(cli.version, 'A local Copilot CLI is required')
const root = await mkdtemp(join(tmpdir(), 'workflow-desktop-send-'))
const home = join(root, 'copilot')
const id = randomUUID()
const nonce = desktopNonceLine('keep going', newNonce())
const prompt = `${nonce}\nContinue the disposable compatibility check.`
const reader = new MeetingTurnReader()
const draft = new PromptDraft()
const model = createCheckModelServer({ reply: () => ({ role: 'assistant', content: KEEP_GOING_MARKER }) })
const turns = []
let session
let lastOutputAt = Date.now()

try {
  await mkdir(home)
  await writeFile(join(home, 'config.json'), JSON.stringify({ trustedFolders: [root] }))
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  const env = {
    ...withoutSensitiveEnvironment(process.env), COPILOT_HOME: home, COPILOT_DISABLE_KEYTAR: '1', COPILOT_OFFLINE: 'true',
    COPILOT_AUTO_UPDATE: 'false', COPILOT_PROVIDER_TYPE: 'openai', COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`,
    COPILOT_MODEL: 'ui-check-model', OPENAI_API_KEY: 'local-workflow-check-only',
  }
  delete env.ELECTRON_RUN_AS_NODE
  session = new PtySession({ file: cli.command, args: [...cli.prefixArgs, '--no-auto-update', `--session-id=${id}`],
    cwd: root, env, sessionId: id, monitorSessionPermissions: true, spawnPty: spawnNodePty })
  session.on('log', () => { lastOutputAt = Date.now() })
  session.on('session-record-reset', reason => reader.reset(reason))
  session.on('session-record', (line, live) => reader.consume(line, live))
  session.on('activity', activity => {
    if (activity === 'idle') {
      const turn = reader.finish()
      if (turn) turns.push(turn)
    }
  })
  const type = input => { draft.note(input); session.write(input) }
  const ready = () => sessionTaskDecision({ status: session.status, activity: session.activity,
    promptVisible: session.recentOutputText.includes('open sidebar'), preset: null, sideChat: false, remote: false,
    draft: !draft.empty, recentInput: !draft.quiet(), picker: draft.beforeFirstEnter,
    dialog: draft.afterCommand && dialogOnScreen(session.recentOutputText), typing: false, bracketedPaste: session.bracketedPaste }, false).result === 'sent'
  const settled = () => Date.now() - lastOutputAt >= 1_800
  const idle = () => session.activity === 'idle' && settled() && ready()
  const bound = async () => {
    await session.refreshSessionRecords()
    const binding = session.bindingDiagnostic
    return binding.kind === 'bound' && binding.sessionId === id && binding.deliveryReady && (await session.prepareMeetingDelivery(id))()
  }

  await session.start()
  await waitFor(() => session.bracketedPaste && settled(), 'bracketed paste in the fresh conversation')
  type(taskPasteSequence('Start the disposable compatibility check.'))
  await delay(300)
  type('\r')
  await waitFor(() => session.bindingDiagnostic.kind === 'bound' && session.bindingDiagnostic.deliveryReady,
    'binding to refresh after the fresh conversation first appeared', 15_000)
  await waitFor(bound, 'verified ownership of the fresh conversation')
  await waitFor(() => turns.some(turn => !turn.desktop && turn.end === 'final') && idle(), 'the first completed human turn and idle prompt')
  const records = (await readFile(join(home, 'session-state', id, 'events.jsonl'), 'utf8')).split('\n')
  const start = records.find(line => line.includes('"type":"session.start"'))
  const recordedVersion = start && JSON.parse(start).data?.copilotVersion
  assert.equal(typeof recordedVersion, 'string', 'The fresh session records its version')
  assert.equal(session.freshSessionVersion, recordedVersion, 'Desktop reads the version from the live root start record')

  type('draft')
  assert.equal(draft.empty, false)
  await waitFor(() => draft.quiet(), 'the quiet interval after typing a draft')
  assert.equal(ready(), false, 'An idle prompt containing a draft is ineligible')
  type('\x7f'.repeat('draft'.length))
  await waitFor(idle, 'the idle prompt after clearing the draft')
  await waitFor(bound, 'fresh ownership evidence immediately before the nudge')
  assert.ok(idle(), 'The prompt is still idle, quiet and empty')
  reader.expectExactDesktopPrompt(nonce)
  type(taskPasteSequence(prompt))
  await delay(300)
  type('\r')
  const turn = await waitFor(() => turns.find(turn => turn.nonce === nonce), 'the completed nonce-marked desktop turn')
  assert.equal(turn.desktop, true)
  assert.equal(turn.content, prompt)
  assert.ok(turn.interactionId, 'The nonce-marked user prompt has a correlated interaction')
  assert.equal(turn.end, 'final')
  assert.equal(turn.finalMessage, KEEP_GOING_MARKER)
  console.log('Desktop send evidence: ' + JSON.stringify({ launchVersion: cli.version, recordedVersion, versionMatchesLaunchProbe: cli.version === recordedVersion }))
  console.log(`PASS: verified binding, idle/empty input, and a correlated desktop turn on ${process.platform}.`)
} catch (error) {
  console.error({ cliVersion: cli.version, activity: session?.activity, status: session?.status, binding: session?.bindingOwnershipDiagnostic,
    expectedSessionCreated: (await readdir(join(home, 'session-state')).catch(() => [])).includes(id), completedTurns: turns.length })
  throw error
} finally {
  await session?.stop()
  model.closeAllConnections()
  if (model.listening) await new Promise(resolve => model.close(resolve))
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
process.exit(0)
