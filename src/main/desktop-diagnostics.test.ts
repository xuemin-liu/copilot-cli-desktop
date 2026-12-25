import assert from 'node:assert/strict'
import test from 'node:test'
import { formatDesktopDiagnostics, redactDiagnosticText } from './desktop-diagnostics.js'

test('redactDiagnosticText masks common secret shapes', () => {
  assert.equal(redactDiagnosticText('COPILOT_PROVIDER_API_KEY=sk-abc123'), 'COPILOT_PROVIDER_API_KEY=[REDACTED]')
  assert.equal(redactDiagnosticText('Authorization: Bearer abc.def.ghi'), 'Authorization: Bearer [REDACTED]')
  assert.equal(redactDiagnosticText('token used: gho_1234567890abcdefgh'), 'token used: [REDACTED]')
  assert.equal(
    redactDiagnosticText('https://example.com/x?access_token=abc123&other=1'),
    'https://example.com/x?access_token=[REDACTED]&other=1',
  )
})

test('quoted secrets and already masked values preserve surrounding punctuation on every pass', () => {
  for (const [input, expected] of [
    ["Fix login({user:'a',password:'b'}) please", "Fix login({user:'a',password:[REDACTED]}) please"],
    ['password="a b".', 'password=[REDACTED].'],
    ['--token="a b").', '--token=[REDACTED]).'],
    ['(--token="abc")', '(--token=[REDACTED])'],
    ['--token "abc", --api-key="abc"; --secret "abc"&', '--token [REDACTED], --api-key=[REDACTED]; --secret [REDACTED]&'],
    ['"Run token=\'abc\'" \x60token="abc"\x60', '"Run token=[REDACTED]" \x60token=[REDACTED]\x60'],
    ['password="a\\"b c".', 'password=[REDACTED].'],
    ["--password 'a\\'b c']),", '--password [REDACTED]]),'],
    ["TOKEN='a'|PASSWORD='my example value'", 'TOKEN=[REDACTED]'],
    ["TOKEN='a'PASSWORD='my,example,value'", 'TOKEN=[REDACTED]'],
    ["tool --password 'test\\' --secret 'my example value'", 'tool --password [REDACTED]'],
    ['https://example.com/?token="abc"#frag', 'https://example.com/?token=[REDACTED]'],
  ] as const) {
    assert.equal(redactDiagnosticText(input), expected)
    assert.equal(redactDiagnosticText(expected), expected)
  }
})

test('shell continuations are joined for masking only, leaving surrounding lines alone', () => {
  for (const newline of ['\n', '\r\n']) for (const symbol of ['\\', '^', '\x60']) {
    const continued = symbol + newline
    const before = 'echo ' + continued + 'hello' + newline
    for (const prefix of ['TOKEN=', 'tool --secret ']) {
      for (const value of [continued + 'private', 'partial' + continued + 'private', continued + '"private text"']) {
        const input = before + prefix + value + newline + 'done'
        assert.equal(redactDiagnosticText(input), before + prefix + '[REDACTED]' + newline + 'done')
      }
    }
  }
})

test('an incomplete JSON value masks only its own line and preserves an empty prefix', () => {
  const prefix = '{"password":"'
  for (const after of ['', '\nNext instruction', '\r\nNext instruction']) {
    assert.equal(redactDiagnosticText(prefix + after), prefix + after)
    for (const partial of ['private', 'private\\', 'private\\"word']) {
      assert.equal(redactDiagnosticText(prefix + partial + after), prefix + '[REDACTED]' + after)
    }
  }
  assert.equal(redactDiagnosticText(prefix + 'private\\"word"}'), prefix + '[REDACTED]"}')
})

test('complete multiline JSON examples stay masked without treating a later quoted instruction as their value', () => {
  for (const newline of ['\n', '\r\n']) {
    const value = ['-----BEGIN KEY-----', 'private-part', '-----END KEY-----'].join(newline)
    assert.equal(redactDiagnosticText('{"privateKey":"' + value + '"}'), '{"privateKey":"[REDACTED]"}')
    assert.equal(redactDiagnosticText('{"token":"abc\\' + newline + 'private-part"}'), '{"token":"[REDACTED]"}')
    const prefix = 'Example: {"token":"' + newline + 'Reply with "done".'
    assert.equal(redactDiagnosticText(prefix), prefix)
  }
})

test('query masks are stable with quoted spaces and overlapping fields', () => {
  for (const [input, expected] of [
    ['Use https://example.org/?token="a b".', 'Use https://example.org/?token=[REDACTED].'],
    ['Use https://example.org/?access_token="a b").', 'Use https://example.org/?access_token=[REDACTED]).'],
    ['Cookie: redirect=/signin?token=', 'Cookie: [REDACTED]'],
    ['Cookie: session=x&token=', 'Cookie: [REDACTED]'],
    ['/signin?token=', '/signin?token=[REDACTED]'],
    ["TOKEN='a'|https://user:abc,private-password@host", 'TOKEN=[REDACTED]'],
    ["TOKEN='a'".repeat(20_000), 'TOKEN=[REDACTED]'],
  ] as const) {
    assert.equal(redactDiagnosticText(input), expected)
    assert.equal(redactDiagnosticText(expected), expected)
  }
})

test('partial masks and attached credentials are masked through the actual delimiter', () => {
  for (const value of ['[RED', '[REDACTED]more', '[REDACTED].more', '[REDACTED]-more', '[REDACTED]"more"', 'foo)bar', '"a b"more']) {
    assert.equal(redactDiagnosticText('secret=[REDACTED]. token=' + value), 'secret=[REDACTED]. token=[REDACTED]')
  }
  for (const value of ['[REDACTED],more', '[REDACTED]&more', '"a b",more', '"a b"more']) {
    assert.equal(redactDiagnosticText('--token ' + value), '--token [REDACTED]')
  }
  for (const separator of [',', ';', '|', '&']) {
    const input = "TOKEN='one'" + separator + '--token "two private words"'
    const masked = redactDiagnosticText(input)
    assert.doesNotMatch(masked, /one|two|private|words/)
    assert.equal(redactDiagnosticText(masked), masked)
  }
  const long = '.'.repeat(500_000)
  assert.equal(redactDiagnosticText('token=[REDACTED]' + long + 'x'), 'token=[REDACTED]')
  assert.equal(redactDiagnosticText('--secret "' + long + ' more'), '--secret [REDACTED]')
})

test('redacts token families, JSON secrets, URL credentials, and cookies', () => {
  const text = redactDiagnosticText([
    'github_pat_1234567890abcdefghij_extra',
    'ghs_1234567890abcdef',
    'sk-1234567890abcdef',
    'AKIA1234567890ABCDEF',
    'eyJabcdefgh.abcdefgh.abcdefgh',
    '"apiKey":"hidden"',
    'https://user:pass@example.com/path',
    'Cookie: session=hidden',
    'TOKEN=bare-token PASSWORD=bare-password API_KEY=bare-key SECRET=bare-secret',
    'copilot --password "command-line-hidden" --token=another-hidden-value',
  ].join('\n'))
  assert.doesNotMatch(text, /hidden|another-hidden-value|bare-|user:pass|github_pat_|ghs_|sk-|AKIA|eyJ/)
})

test('a large single-line Git addition is scanned once and remote credentials are still removed', () => {
  const line = '+' + 'a'.repeat(2 * 1024 * 1024)
  assert.ok(redactDiagnosticText(line + '\n+12.git+ssh://user:password@host/repo') === line + '\n+12.git+ssh://[REDACTED]@host/repo')
})

test('redactDiagnosticText leaves ordinary text untouched', () => {
  assert.equal(redactDiagnosticText('Session started successfully.'), 'Session started successfully.')
})

test('formatDesktopDiagnostics includes resolution, tabs, and redacted logs', () => {
  const text = formatDesktopDiagnostics({
    desktopVersion: '0.1.0',
    resolution: { kind: 'direct', command: 'copilot', prefixArgs: [], resolvedPath: null, version: '0.9.1', error: null },
    activeWorkspace: 'C:\\work\\project',
    tabs: [{ title: 'Copilot', status: 'running', processId: 4242, screen: 'composer=awaiting-redraw' }],
    recentLogs: ['GH_TOKEN=gho_1234567890abcdefgh should be redacted'],
    error: null,
  }, new Date('2026-08-24T00:00:00.000Z'))

  assert.match(text, /Desktop version: 0\.1\.0/)
  assert.match(text, /Copilot CLI resolution: direct \(copilot\) version 0\.9\.1/)
  assert.match(text, /Active workspace: C:\\work\\project/)
  assert.match(text, /Copilot: running \(pid 4242\) screen: composer=awaiting-redraw/)
  assert.doesNotMatch(text, /gho_1234567890abcdefgh/)
})

test('formatDesktopDiagnostics handles the empty/unresolved state', () => {
  const text = formatDesktopDiagnostics({
    desktopVersion: '0.1.0',
    resolution: null,
    activeWorkspace: null,
    tabs: [],
    recentLogs: [],
    error: null,
  })
  assert.match(text, /not attempted yet/)
  assert.match(text, /not selected/)
  assert.match(text, /\(none\)/)
})
