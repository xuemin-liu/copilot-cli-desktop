import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AGENT_CLI_SETTINGS,
  antigravitySingleConversationArgs,
  buildOtherCliLaunchArgs,
  claudeFamilyOverride,
  claudeModelNotRestored,
  claudeSeparatesUltracode,
  describeOtherCliPermissions,
  helpListsFlag,
  incompatibleOtherCliFields,
  otherCliModelsOnly,
  normalizeOtherCliConfig,
  normalizePerCliConfig,
  resumeOtherCliConfig,
  validateOtherCliConfig,
  withoutUnusableSelection,
} from './agent-cli-settings.js'

test('model effort survives settings validation and restore and uses the installed CLI’s launch flag', () => {
  const saved = {
    claude: { model: 'sonnet', reasoningEffort: 'max', approval: 'plan' },
    codex: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
  }
  assert.deepEqual(validateOtherCliConfig(saved, undefined), saved)
  assert.deepEqual(normalizeOtherCliConfig(saved), saved)
  assert.deepEqual(otherCliModelsOnly(saved), {
    claude: { model: 'sonnet', reasoningEffort: 'max' },
    codex: saved.codex,
  })
  assert.deepEqual(buildOtherCliLaunchArgs('claude', saved.claude),
    ['--permission-mode', 'plan', '--model', 'sonnet', '--effort', 'max'])
  assert.deepEqual(buildOtherCliLaunchArgs('codex', saved.codex),
    ['--model', 'gpt-6.2-sol', '--config', 'model_reasoning_effort="high"'])
  const execHelp = '--model <model>\n--effort <LEVEL>'
  assert.deepEqual(buildOtherCliLaunchArgs('codex', saved.codex, execHelp),
    ['--model', 'gpt-6.2-sol', '--effort', 'high'])
  assert.deepEqual(incompatibleOtherCliFields('codex', saved.codex, execHelp, true), [])
  assert.deepEqual(incompatibleOtherCliFields('codex', saved.codex, '--model <model>\n--config <key=value>'), [])
  assert.deepEqual(incompatibleOtherCliFields('codex', saved.codex, '--model <model>').map((field) => field.key), ['reasoningEffort'])
  assert.throws(() => validateOtherCliConfig({ codex: { reasoningEffort: 'wrong' } }, undefined), /does not support reasoning effort/)
})

test('buildOtherCliLaunchArgs emits Claude approval and model as separate tokens, including allow-all', () => {
  assert.deepEqual(
    buildOtherCliLaunchArgs('claude', { approval: 'plan', model: 'claude-sonnet-5' }),
    ['--permission-mode', 'plan', '--model', 'claude-sonnet-5'],
  )
  assert.deepEqual(
    buildOtherCliLaunchArgs('claude', { approval: 'allow-all', model: 'claude-sonnet-5' }),
    ['--dangerously-skip-permissions', '--model', 'claude-sonnet-5'],
  )
})

test('buildOtherCliLaunchArgs emits Codex approval and sandbox independently, and allow-all supersedes sandbox', () => {
  assert.deepEqual(
    buildOtherCliLaunchArgs('codex', { approval: 'never', sandbox: 'read-only', model: 'gpt-5-codex' }),
    ['--ask-for-approval', 'never', '--sandbox', 'read-only', '--model', 'gpt-5-codex'],
  )
  assert.deepEqual(
    buildOtherCliLaunchArgs('codex', { approval: 'never', sandbox: 'danger-full-access' }),
    ['--ask-for-approval', 'never', '--sandbox', 'danger-full-access'],
  )
  assert.deepEqual(
    buildOtherCliLaunchArgs('codex', { approval: 'allow-all', sandbox: 'read-only', model: 'gpt-5-codex' }),
    ['--dangerously-bypass-approvals-and-sandbox', '--model', 'gpt-5-codex'],
  )
  // Approval without sandbox leaves sandbox untouched.
  assert.deepEqual(buildOtherCliLaunchArgs('codex', { approval: 'on-request' }), ['--ask-for-approval', 'on-request'])
})

test('buildOtherCliLaunchArgs emits Antigravity approval modes and model as separate tokens', () => {
  assert.deepEqual(buildOtherCliLaunchArgs('antigravity', { model: 'some-model' }), ['--model', 'some-model'])
  assert.deepEqual(
    buildOtherCliLaunchArgs('antigravity', { approval: 'auto', model: 'some-model' }),
    ['--mode', 'auto', '--model', 'some-model'],
  )
  assert.deepEqual(
    buildOtherCliLaunchArgs('antigravity', { approval: 'allow-all', model: 'some-model' }),
    ['--dangerously-skip-permissions', '--model', 'some-model'],
  )
})

test('an unset config inherits: no flags at all', () => {
  assert.deepEqual(buildOtherCliLaunchArgs('claude', undefined), [])
  assert.deepEqual(buildOtherCliLaunchArgs('claude', {}), [])
  assert.deepEqual(buildOtherCliLaunchArgs('codex', { model: 'x' }), ['--model', 'x'])
})

test('a model string with spaces stays a single token (no shell quoting needed)', () => {
  assert.deepEqual(buildOtherCliLaunchArgs('claude', { model: 'my model v2' }), ['--model', 'my model v2'])
})

test('buildOtherCliLaunchArgs throws on an unsupported saved level rather than launching bare', () => {
  assert.throws(() => buildOtherCliLaunchArgs('claude', { approval: 'bypassPermissions' }), /does not support approval/)
})

test('a model that looks like a flag is refused, so it can never inject an argument', () => {
  assert.deepEqual(buildOtherCliLaunchArgs('claude', { model: '--dangerously-skip-permissions' }), [])
  assert.deepEqual(normalizePerCliConfig('claude', { model: '--evil' }), {})
})

test('reading a saved config keeps a well-formed level this build does not know, and drops malformed input', () => {
  assert.deepEqual(
    normalizePerCliConfig('codex', { approval: 'on-request', sandbox: 'danger-full-access', model: '  gpt-5  ', extra: 'x' }),
    { approval: 'on-request', sandbox: 'danger-full-access', model: 'gpt-5' },
  )
  assert.deepEqual(normalizePerCliConfig('codex', { approval: 'not a level!', sandbox: 7, model: '--x' }), {})
  assert.deepEqual(normalizePerCliConfig('antigravity', { approval: 'allow-all', sandbox: 'read-only' }), { approval: 'allow-all' })
})

test('normalizeOtherCliConfig drops CLIs with no usable settings', () => {
  assert.deepEqual(
    normalizeOtherCliConfig({ claude: { approval: 'plan' }, codex: { approval: '--bogus' }, junk: { model: 'x' } }),
    { claude: { approval: 'plan' } },
  )
  assert.deepEqual(normalizeOtherCliConfig(null), {})
  assert.deepEqual(normalizeOtherCliConfig('nope'), {})
})

test('every descriptor level maps to a non-empty flag list', () => {
  for (const descriptor of Object.values(AGENT_CLI_SETTINGS)) {
    for (const selector of descriptor.selectors) {
      for (const level of selector.levels) assert.ok(level.args.length > 0, `${descriptor.cli}/${level.value}`)
    }
  }
})

test('a saved approval this build no longer knows survives restore and blocks launch instead of being dropped', () => {
  // The reviewer's case: a saved Claude futureMode approval next to a valid model.
  const saved = normalizePerCliConfig('claude', { approval: 'futureMode', model: 'claude-sonnet-5' })
  assert.deepEqual(saved, { approval: 'futureMode', model: 'claude-sonnet-5' })
  assert.throws(() => buildOtherCliLaunchArgs('claude', saved), /does not support approval "futureMode"/)
  const blocked = incompatibleOtherCliFields('claude', saved, '--permission-mode <mode>\n--model <model>')
  assert.deepEqual(blocked.map((field) => [field.key, field.value]), [['approval', 'futureMode']])
})

test('incompatibleOtherCliFields checks each configured flag against the installed CLI help', () => {
  const help = 'Options:\n  --permission-mode <mode>  Permission mode\n  --model <model>  Model'
  assert.deepEqual(incompatibleOtherCliFields('claude', { approval: 'plan', model: 'm' }, help), [])
  assert.deepEqual(incompatibleOtherCliFields('claude', {}, null), [], 'nothing configured needs no check')
  assert.deepEqual(incompatibleOtherCliFields('claude', undefined, null), [])
  // A build whose help has no --model: the model field is named, the supported approval is not.
  const noModel = incompatibleOtherCliFields('claude', { approval: 'plan', model: 'm' }, 'Options:\n  --permission-mode <mode>')
  assert.deepEqual(noModel.map((field) => field.key), ['model'])
  assert.match(noModel[0]!.reason, /does not list --model/)
  // Help that could not be read: every configured field is unverified and blocked.
  assert.deepEqual(incompatibleOtherCliFields('codex', { approval: 'never', sandbox: 'read-only' }, null).map((field) => field.key), ['approval', 'sandbox'])
})

test('Antigravity model is blocked when the resolved agy does not list --model', () => {
  const nodeLikeHelp = 'Usage: node [options] [ script.js ]\n  --version\n  --eval'
  assert.deepEqual(incompatibleOtherCliFields('antigravity', { model: 'model-x' }, nodeLikeHelp).map((field) => field.key), ['model'])
})

test('helpListsFlag matches a whole option name only', () => {
  assert.equal(helpListsFlag('  --model <model>', '--model'), true)
  assert.equal(helpListsFlag('  -m, --model=MODEL', '--model'), true)
  assert.equal(helpListsFlag('  --model-provider <id>', '--model'), false)
  assert.equal(helpListsFlag('  --no-model', '--model'), false)
})

test('validateOtherCliConfig rejects malformed new values instead of dropping them', () => {
  assert.throws(() => validateOtherCliConfig({ claude: { model: '--bad' } }, undefined), /not a usable model name/)
  assert.throws(() => validateOtherCliConfig({ claude: { approval: 'bypassPermissions' } }, undefined), /does not support approval mode/)
  assert.throws(() => validateOtherCliConfig({ bash: { model: 'x' } }, undefined), /Unknown CLI/)
  assert.throws(() => validateOtherCliConfig({ antigravity: { sandbox: 'read-only' } }, undefined), /has no setting "sandbox"/)
  assert.deepEqual(validateOtherCliConfig({ antigravity: { approval: 'allow-all' } }, undefined), { antigravity: { approval: 'allow-all' } })
  assert.throws(() => validateOtherCliConfig({ codex: { approval: 5 } }, undefined), /Invalid codex approval/)
  assert.throws(() => validateOtherCliConfig([], undefined), /Invalid settings/)
})

test('validateOtherCliConfig treats an empty value as an intentional clear', () => {
  assert.deepEqual(validateOtherCliConfig({ claude: { approval: '', model: 'claude-sonnet-5' }, codex: { model: '' } }, undefined),
    { claude: { model: 'claude-sonnet-5' } })
  assert.deepEqual(validateOtherCliConfig(undefined, { claude: { model: 'x' } }), {})
})

test('validateOtherCliConfig keeps an unsupported saved level only when it is unchanged', () => {
  const previous = { claude: { approval: 'futureMode' } }
  assert.deepEqual(validateOtherCliConfig({ claude: { approval: 'futureMode', model: 'm' } }, previous), { claude: { approval: 'futureMode', model: 'm' } })
  assert.throws(() => validateOtherCliConfig({ codex: { approval: 'futureMode' } }, previous), /does not support approval/)
})

test('Codex persistent effort survives validation and launch', () => {
  const codex = { model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }
  assert.deepEqual(validateOtherCliConfig({ codex }, undefined), { codex })
  assert.deepEqual(buildOtherCliLaunchArgs('codex', codex), [
    '--model', codex.model, '--config', 'model_reasoning_effort="persistent"',
  ])
})

test('permission previews show unsupported settings and omit bypassed Codex sandbox settings', () => {
  const bypass = describeOtherCliPermissions('codex', { approval: 'allow-all', sandbox: 'read-only' })
  assert.match(bypass, /Allow all/)
  assert.doesNotMatch(bypass, /Read only/)
  assert.match(describeOtherCliPermissions('codex', { sandbox: 'read-only' }), /Read only/)
  assert.equal(describeOtherCliPermissions('codex', undefined), 'Use CLI settings')
  assert.equal(describeOtherCliPermissions('claude', { approval: 'future' }), 'future (unsupported)')
  assert.equal(describeOtherCliPermissions('antigravity', undefined), 'Use CLI settings')
})

const NONE = { effort: null, ultracode: null, model: null, askedModel: null, modelRestored: true } as const

test('resuming a stored conversation keeps its permissions and what it last used, not the saved model and effort', () => {
  const codex = { approval: 'never', sandbox: 'read-only', model: 'gpt-x', reasoningEffort: 'high' }
  assert.deepEqual(resumeOtherCliConfig('codex', codex), { approval: 'never', sandbox: 'read-only' })
  assert.deepEqual(codex, { approval: 'never', sandbox: 'read-only', model: 'gpt-x', reasoningEffort: 'high' }, 'the saved settings are untouched')
  const antigravity = { approval: 'plan', model: 'gemini-x' }
  assert.deepEqual(resumeOtherCliConfig('antigravity', antigravity), antigravity)
  for (const cli of ['claude', 'codex', 'antigravity'] as const) assert.deepEqual(resumeOtherCliConfig(cli, undefined), {})

  const saved = { approval: 'plan', model: 'opus', reasoningEffort: 'low' }
  const resumed = (effort: string | null, ultracode: 'on' | 'off' | null = null, reasoningEffort = 'low') =>
    resumeOtherCliConfig('claude', { ...saved, reasoningEffort }, { ...NONE, askedModel: 'claude-opus-5-5', effort, ultracode })
  assert.deepEqual(resumed('max'), { approval: 'plan', reasoningEffort: 'max' })
  assert.deepEqual(resumed(null), { approval: 'plan', reasoningEffort: 'low' }, 'nothing recorded: the saved effort stands')
  assert.deepEqual(resumed('inherit'), { approval: 'plan' })
  assert.deepEqual(resumeOtherCliConfig('claude', undefined, { ...NONE, effort: 'high' }), { reasoningEffort: 'high' })

  // A transcript records ultracode as xhigh.
  assert.equal(resumed('xhigh', null, 'ultracode').reasoningEffort, 'ultracode')
  assert.equal(resumed('xhigh', 'off', 'ultracode').reasoningEffort, 'xhigh')
  assert.equal(resumed('xhigh', 'on').reasoningEffort, 'ultracode')
  assert.equal(resumed('xhigh').reasoningEffort, 'xhigh')
  assert.equal(resumed('high', 'on', 'ultracode').reasoningEffort, 'high', 'the flag would raise the level')
  // Without a recorded level, what ultracode was last set to still counts.
  assert.equal(resumed(null, 'off', 'ultracode').reasoningEffort, 'xhigh')
  assert.equal(resumed(null, 'on', 'ultracode').reasoningEffort, 'ultracode')
  assert.equal(resumed(null, 'on', 'xhigh').reasoningEffort, 'ultracode')
})

test('where ultracode is a switch of its own, a resume keeps it at every effort', () => {
  const resumed = (effort: string | null, ultracode: 'on' | 'off' | null, reasoningEffort?: string) =>
    resumeOtherCliConfig('claude', reasoningEffort ? { reasoningEffort } : {}, { ...NONE, effort, ultracode }, {}, true)
  assert.deepEqual(resumed('high', 'on'), { reasoningEffort: 'high', ultracode: 'on' })
  assert.deepEqual(resumed('high', null, 'ultracode'), { reasoningEffort: 'high', ultracode: 'on' }, 'started with it, then only the level changed')
  assert.deepEqual(resumed('high', 'off', 'ultracode'), { reasoningEffort: 'high' })
  assert.deepEqual(resumed('inherit', 'on'), { ultracode: 'on' }, 'the level stays with Claude Code')
  assert.deepEqual(resumed('xhigh', 'on'), { reasoningEffort: 'ultracode' }, 'the flag says both')
  assert.deepEqual(resumed('high', null), { reasoningEffort: 'high' })

  const config = resumed('high', 'on')
  assert.deepEqual(buildOtherCliLaunchArgs('claude', config), ['--effort', 'high', '--settings', '{"ultracode":true}'])
  assert.deepEqual(incompatibleOtherCliFields('claude', config, '--effort --settings'), [])
  assert.deepEqual(withoutUnusableSelection('claude', config, '--effort'), { reasoningEffort: 'high' }, 'never stops a resume')
  assert.deepEqual(normalizePerCliConfig('claude', config), { reasoningEffort: 'high' }, 'never saved')
  assert.throws(() => validateOtherCliConfig({ claude: config }, undefined), /has no setting/)
})

test('Claude Code versions are compared as releases', () => {
  for (const version of ['2.1.284', '2.1.300', '2.2.0', '3.0.0', '2.1.358 (Claude Code)']) assert.equal(claudeSeparatesUltracode(version), true, version)
  for (const version of [null, undefined, 2, '', 'unknown', '2.1.283', '2.0.999', '2.1.284-beta.1']) assert.equal(claudeSeparatesUltracode(version), false, String(version))
})

test('a Claude Code permission mode is used only where the help that lists the modes has it', () => {
  const help = (modes: string) => `  --permission-mode <mode>   Permission mode to use for the\n      session (choices: ${modes})\n  --model <model>`
  const now = help('"acceptEdits", "auto",\n      "bypassPermissions", "manual", "dontAsk", "plan"')
  const old = help('"acceptEdits", "bypassPermissions", "default", "plan"')
  const refused = (approval: string, text: string) => incompatibleOtherCliFields('claude', { approval }, text).map(field => field.reason)
  for (const approval of ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk']) assert.deepEqual(refused(approval, now), [], approval)
  for (const approval of ['plan', 'manual', 'acceptEdits']) assert.deepEqual(refused(approval, old), [], approval)
  assert.match(refused('auto', old)[0]!, /permission mode auto/)
  assert.match(refused('dontAsk', old)[0]!, /permission mode dontAsk/)
  assert.deepEqual(refused('auto', '--permission-mode <mode>'), [], 'help without a list says nothing')
  assert.deepEqual(['manual', 'auto', 'dontAsk'].map(approval => buildOtherCliLaunchArgs('claude', { approval })[1]), ['default', 'auto', 'dontAsk'])
})

test('a resumed Claude Code session gets its own model: the chosen one, else the saved one, unless its turns show another', () => {
  const model = (saved: string | undefined, selection: object, env: Record<string, string> = {}) =>
    resumeOtherCliConfig('claude', saved ? { model: saved } : {}, { ...NONE, ...selection }, env).model
  const set = { ANTHROPIC_MODEL: 'haiku' }
  const sonnet = 'claude-sonnet-5-5'
  // Nothing answered yet, so Claude Code has no model to resume on.
  assert.equal(model('opus', {}), 'opus')
  assert.equal(model('opus', { model: 'sonnet' }), 'sonnet')
  assert.equal(model(undefined, {}), undefined)
  // Claude Code resumes on the latest model of a family by itself, unless the environment wins or a skill answered last.
  const opus = { askedModel: 'claude-opus-5-5' }
  assert.equal(model('opus', opus), undefined)
  assert.equal(model('opus', opus, set), 'opus')
  assert.equal(model('opus', { ...opus, modelRestored: false }), 'opus')
  assert.equal(model(undefined, { ...opus, modelRestored: false }), 'claude-opus-5-5')
  // It replaces these, so they are passed.
  assert.equal(model('opusplan', opus), 'opusplan')
  assert.equal(model('opusplan', { askedModel: sonnet }), 'opusplan')
  assert.equal(model('claude-sonnet-4-5[1m]', { askedModel: 'claude-sonnet-4-5-20250929' }), 'claude-sonnet-4-5[1m]')
  assert.equal(model('opus', { model: 'claude-opus-4-8', askedModel: 'claude-opus-4-8' }), 'claude-opus-4-8')
  // The session moved to another model in a way that its transcript does not say.
  for (const saved of ['opus', 'claude-sonnet-4-5', undefined]) {
    assert.equal(model(saved, { askedModel: sonnet }), undefined)
    assert.equal(model(saved, { askedModel: sonnet }, set), sonnet)
  }
  assert.equal(model('opusplan', { askedModel: 'claude-haiku-5-5' }, set), 'claude-haiku-5-5')
  assert.equal(model('opus', { model: 'sonnet', askedModel: 'claude-haiku-5-5' }, set), 'claude-haiku-5-5')
  // A gateway's own names, which it does not report back.
  const gateway = { askedModel: 'my-gateway/opus', modelRestored: false }
  assert.equal(model('my-gateway/opus', gateway), 'my-gateway/opus')
  assert.equal(model('sonnet', gateway), 'my-gateway/opus')
  const prefixed = '@prod/claude-opus-5-5'
  assert.equal(model('opus', { askedModel: prefixed, modelRestored: false }), prefixed, 'the alias is another deployment')
  assert.equal(model('opus', { askedModel: prefixed }, { ANTHROPIC_DEFAULT_OPUS_MODEL: prefixed }), 'opus')
  const remapped = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'big-one' }
  assert.equal(model('opusplan', { askedModel: 'big-one' }, remapped), 'opusplan')
  assert.equal(model('opus', { askedModel: 'big-one' }, remapped), 'opus')
  assert.equal(model('sonnet', { askedModel: 'big-one' }, remapped), 'big-one')
  // A choice with an unknown name is never taken for the saved model.
  assert.equal(model('opus', { model: 'inherit' }, set), undefined)
  assert.equal(model('opus', { model: 'inherit', ...opus }, set), 'claude-opus-5-5')
})

test('the environment decides whether Claude Code restores a model, and what its aliases stand for', () => {
  for (const env of [
    { ANTHROPIC_MODEL: 'haiku' }, { ANTHROPIC_DEFAULT_MODEL: 'x' }, { ANTHROPIC_DEFAULT_OPUS_MODEL: 'x' }, { anthropic_model: 'x' },
    { CLAUDE_CODE_USE_BEDROCK: '1' }, { CLAUDE_CODE_USE_VERTEX: 'true' }, { CLAUDE_CODE_USE_FOUNDRY: '1' },
  ]) assert.equal(claudeModelNotRestored(env), true, JSON.stringify(env))
  for (const env of [
    {}, { ANTHROPIC_MODEL: ' ' }, { ANTHROPIC_MODEL: undefined }, { ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'x' }, { ANTHROPIC_API_KEY: 'x' },
    { CLAUDE_CODE_USE_BEDROCK: '0' },
  ]) assert.equal(claudeModelNotRestored(env), false, JSON.stringify(env))
  assert.equal(claudeFamilyOverride({ anthropic_default_opus_model: ' x ' }, 'opus'), 'x')
  assert.equal(claudeFamilyOverride({ ANTHROPIC_DEFAULT_HAIKU_MODEL: 'x', ANTHROPIC_DEFAULT_OPUS_MODEL: ' ' }, 'opus'), undefined)
})

test('a model or effort the CLI cannot take is left out of a resume; permissions are not', () => {
  const config = { approval: 'plan', reasoningEffort: 'high' }
  assert.deepEqual(withoutUnusableSelection('claude', config, '--permission-mode --effort'), config)
  assert.deepEqual(withoutUnusableSelection('claude', config, '--permission-mode'), { approval: 'plan' })
  assert.deepEqual(withoutUnusableSelection('claude', config, null), { approval: 'plan' })
  assert.deepEqual(withoutUnusableSelection('claude', { ...config, reasoningEffort: 'ultra9' }, '--permission-mode --effort'), { approval: 'plan' })
  const model = { ...config, model: 'claude-sonnet-5-5' }
  assert.deepEqual(withoutUnusableSelection('claude', model, '--permission-mode --effort --model'), model)
  assert.deepEqual(withoutUnusableSelection('claude', model, '--permission-mode --effort'), config)
  assert.deepEqual(withoutUnusableSelection('claude', model, null), { approval: 'plan' })
  const antigravity = { model: 'gemini-x' }
  assert.equal(withoutUnusableSelection('antigravity', antigravity, null), antigravity, 'it does not restore the model by itself')
})

test('Antigravity single-conversation guard prevents agentViewOnStart on bare interactive launches', () => {
  const legacy = 'Usage of agy:\n  --settings  Session settings\n  --no-server  Embedded server\n\nAvailable subcommands:\n  acp  Start ACP\n'
  assert.deepEqual(antigravitySingleConversationArgs(legacy, [], false), [])
  const help = legacy + '  agentview  Open Agent View\n'
  assert.deepEqual(antigravitySingleConversationArgs(help, [], false), ['--settings', '{"agentViewOnStart":false}'])
  assert.deepEqual(antigravitySingleConversationArgs(help, ['--no-server'], false), ['--settings', '{"agentViewOnStart":false}'])
  assert.deepEqual(antigravitySingleConversationArgs(help, ['--settings', 'bridge.json'], false), [])
  assert.deepEqual(antigravitySingleConversationArgs(help, ['--settings={"foo":true}'], false), [])
  assert.deepEqual(antigravitySingleConversationArgs(help, [], true), [])
  assert.deepEqual(antigravitySingleConversationArgs('  --no-server\n', [], false), [])
  assert.deepEqual(antigravitySingleConversationArgs(null, [], false), [])
})
