import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { MAX_TELEMETRY_TEXT, restorableUrl, sanitizedHeaders, sanitizedText, sanitizedUrl } from './browser-privacy.js'

test('credential header names redact both string and array representations', () => {
  const names = ['Authorization', 'Proxy-Authorization', 'Cookie', 'Set-Cookie', 'X-API-Key',
    'X-Auth-Token', 'X-CSRF-Token', 'X-XSRF-Token', 'X-Amz-Security-Token', 'X-GitHub-Token', 'X-Session-ID']
  for (const name of names) {
    assert.equal(sanitizedHeaders({ [name]: 'header-secret' })[name], '[redacted]')
    assert.deepEqual(sanitizedHeaders({ [name]: ['header-secret', 'second-secret'] })[name], ['[redacted]'])
  }
  assert.deepEqual(sanitizedHeaders({ Accept: 'application/json' }), { Accept: 'application/json' })
})

test('URL telemetry redacts duplicate, encoded and signed credentials while keeping ordinary routing', () => {
  const raw = 'https://user:pass@example.test/path?q=search&%61ccess_token=first&access_token=second&X-Amz-Signature=signed&code=oauth&state=state-secret#access_token=hash-secret'
  const result = new URL(sanitizedUrl(raw))
  assert.equal(result.username, '')
  assert.equal(result.password, '')
  assert.equal(result.searchParams.get('q'), 'search')
  assert.deepEqual(result.searchParams.getAll('access_token'), ['[redacted]'])
  for (const name of ['X-Amz-Signature', 'code', 'state']) assert.equal(result.searchParams.get(name), '[redacted]')
  for (const secret of ['first', 'second', 'signed', 'oauth', 'state-secret', 'hash-secret']) assert.ok(!result.href.includes(secret))
  assert.equal(sanitizedUrl('file:///project/main.js'), 'file:///project/main.js')
})

test('URL-bearing response headers handle absolute and relative callback forms', () => {
  const result = sanitizedHeaders({
    Location: ['/callback?code=location-secret'],
    Referer: ['https://example.test/callback?token=referer-secret'],
    Refresh: ['0; url="/callback?code=refresh-secret"'],
    Link: ['</callback?code=link-secret>; rel="next"'],
  })
  assert.ok(!JSON.stringify(result).includes('-secret'))
  assert.ok(result.Location![0]!.startsWith('/callback?'))
  assert.ok(result.Refresh![0]!.startsWith('0; url="/callback?'))
  for (const value of ['callback?code=relative-secret', '../callback?token=parent-secret', '//example.test/?code=host-secret']) {
    for (const name of ['Location', 'Content-Location', 'Referer']) assert.ok(!sanitizedHeaders({ [name]: value })[name]!.includes('-secret'))
    assert.ok(!sanitizedHeaders({ Link: `<${value}>; rel="next"`, Refresh: `0; url=${value}` }).Link!.includes('-secret'))
    assert.ok(!sanitizedHeaders({ Refresh: `0; url=${value}` }).Refresh!.includes('-secret'))
  }
})

test('recognizable console credentials are masked while exception text remains useful', () => {
  const result = sanitizedText('Error: request failed https://example.test/?token=url-secret {"x-api-key":"json-secret"} password=field-secret Bearer bearer-secret')
  assert.ok(!result.includes('-secret'))
  assert.ok(result.startsWith('Error: request failed'))
  assert.equal(sanitizedText('TypeError: fixture exception at main.js:42'), 'TypeError: fixture exception at main.js:42')
})

test('restore strips ordinary queries and rejects auth callbacks and fragment routes', () => {
  assert.equal(restorableUrl('http://localhost:3000/page?q=search'), 'http://localhost:3000/page')
  for (const suffix of ['?code=secret', '?%74oken=secret', '?state=secret', '#/route', '#access_token=secret']) {
    assert.equal(restorableUrl(`https://example.test/callback${suffix}`), null)
  }
  assert.throws(() => restorableUrl('file:///private'), /HTTP or HTTPS/)
})

test('field scanning preserves nested fields and masks escaped or unfinished quoted secrets', () => {
  for (const value of ['token="first secret remainder', "token='first secret remainder",
    'token="first\\" secret remainder" visible', "token='first\\' secret remainder' visible",
    'result={"token":"nested-secret"}', 'safe="ordinary" token="secret remainder"',
    'token":"leaked-secret"', "token':'leaked-secret'", "'token\":'leaked-secret'"]) {
    const result = sanitizedText(value)
    assert.ok(!result.includes('secret'), result)
    assert.ok(result.includes('[redacted]'), result)
  }
  assert.equal(sanitizedText('safe="ordinary value"'), 'safe="ordinary value"')
})

test('Authorization, Proxy-Authorization, Cookie, and Set-Cookie headers redact whole values', () => {
  const singleLines = [
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: [redacted]'],
    ['Proxy-Authorization: Basic cHJveHk6c2VjcmV0', 'Proxy-Authorization: [redacted]'],
    ['Authorization: Digest username="alice", realm="api", nonce="n1", response="deadbeef"', 'Authorization: [redacted]'],
    ['Authorization: AWS4-HMAC-SHA256 Credential=AKIASECRET/20261222/us-east-1/s3/aws4_request, Signature=abcdef', 'Authorization: [redacted]'],
    ['Cookie: a=1; sid=secret2; prefs={"u":"alice"}; extra=secret3', 'Cookie: [redacted]'],
    ['Set-Cookie: sid=secret1; Path=/; HttpOnly; Secure; SameSite=Lax', 'Set-Cookie: [redacted]'],
    ['document.cookie = a=1; b=secret2', 'document.cookie = [redacted]'],
    ['Cookie: "a"=1; b=secret2', 'Cookie: [redacted]'],
    ['Cookie: "a" =1; sid=secret2', 'Cookie: [redacted]'],
    ['Cookie: "a=1" ; sid=secret2', 'Cookie: [redacted]'],
    ['Cookie: "a=1", sid=secret2', 'Cookie: [redacted]'],
    ["Error: invalid header 'Cookie: \"a=1\"; sid=secret2'", "Error: invalid header 'Cookie: [redacted]"],
    ["Error: invalid header 'Cookie: \"a\"=1; b=secret2'", "Error: invalid header 'Cookie: [redacted]"],
    ['Error: invalid header "Cookie: \'a=1\'; sid=secret2"', 'Error: invalid header "Cookie: [redacted]'],
    ["Error: invalid header 'Cookie: \"a=1\", sid=secret2'", "Error: invalid header 'Cookie: [redacted]"],
    ['Cookie: {"u":"alice"}; sid=secret2', 'Cookie: [redacted]'],
    ['Cookie: 123=secret1; sid=secret2', 'Cookie: [redacted]'],
    ['Authorization: true secret-token', 'Authorization: [redacted]'],
    ['Cookie: sid="]exampleHidden"', 'Cookie: [redacted]'],
    ['Set-Cookie: sid="}exampleHidden"; Path=/; HttpOnly', 'Set-Cookie: [redacted]'],
    ['Cookie: prefs="]"; sid=exampleHidden', 'Cookie: [redacted]'],
    ['Authorization: Digest username="]alice", response="exampleHidden"', 'Authorization: [redacted]'],
  ] as const
  for (const [input, expected] of singleLines) {
    assert.equal(sanitizedText(input), expected, input)
  }

  // Multi-line LF and CRLF HTTP blocks redact sensitive headers and preserve non-sensitive headers.
  const lfBlock = [
    'GET /api HTTP/1.1',
    'Host: example.test',
    'Authorization: Basic dXNlcjpwYXNz',
    'Proxy-Authorization: Basic cHJveHk6c2VjcmV0',
    'Cookie: a=1; sid=secret2',
    'Set-Cookie: sid=secret3; Path=/; HttpOnly',
    'Accept: application/json',
  ].join('\n')
  assert.equal(sanitizedText(lfBlock), [
    'GET /api HTTP/1.1',
    'Host: example.test',
    'Authorization: [redacted]',
    'Proxy-Authorization: [redacted]',
    'Cookie: [redacted]',
    'Set-Cookie: [redacted]',
    'Accept: application/json',
  ].join('\n'))

  const crlfBlock = lfBlock.replaceAll('\n', '\r\n')
  assert.equal(sanitizedText(crlfBlock), sanitizedText(lfBlock).replaceAll('\n', '\r\n'))
})

test('whole-line header scanning preserves structured objects, query strings, and handles newline edge cases', () => {
  // Structured JSON and JS object literals preserve sibling fields.
  assert.equal(
    sanitizedText('{"Authorization":"Basic dXNlcjpwYXNz","Accept":"application/json"}'),
    '{"Authorization":[redacted],"Accept":"application/json"}',
  )
  assert.equal(
    sanitizedText('{ Cookie: "a=1; b=secret", Accept: "text/html" }'),
    '{ Cookie: [redacted], Accept: "text/html" }',
  )
  assert.equal(
    sanitizedText('{ Cookie: "a=1; b=secret" }'),
    '{ Cookie: [redacted] }',
  )
  assert.equal(
    sanitizedText('{\n  Cookie:\n    "a=1; b=secret",\n  Accept: "text/html"\n}'),
    '{\n  Cookie:\n    [redacted],\n  Accept: "text/html"\n}',
  )
  assert.equal(
    sanitizedText('{\n  "Authorization":\n    "Basic dXNlcjpwYXNz",\n  "Accept": "application/json"\n}'),
    '{\n  "Authorization":\n    [redacted],\n  "Accept": "application/json"\n}',
  )
  // Non-string scalar and inline composite values in JSON/JS objects preserve sibling fields and redact following credentials.
  assert.equal(
    sanitizedText('{"Cookie":null,"Authorization":\n  "Basic dXNlcjpwYXNz"}'),
    '{"Cookie":[redacted],"Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{ Authorization: null, password:\n  "mysecret" }'),
    '{ Authorization: [redacted], password:\n  [redacted] }',
  )
  assert.equal(
    sanitizedText('{"Authorization":null,"Accept":"application/json"}'),
    '{"Authorization":[redacted],"Accept":"application/json"}',
  )
  assert.equal(
    sanitizedText('{ Cookie: null, Accept: "text/html" }'),
    '{ Cookie: [redacted], Accept: "text/html" }',
  )
  assert.equal(
    sanitizedText('{"headers":{"Authorization":null},"url":"/api/v1/user","status":401}'),
    '{"headers":{"Authorization":[redacted]},"url":"/api/v1/user","status":401}',
  )
  assert.equal(
    sanitizedText('{ Cookie: undefined, Authorization: false, status: 401 }'),
    '{ Cookie: [redacted], Authorization: [redacted], status: 401 }',
  )
  assert.equal(
    sanitizedText('{"Cookie":["a=secret1","b=secret2"],"Authorization":\n  "Basic dXNlcjpwYXNz"}'),
    '{"Cookie":[redacted],"Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"Cookie":{"a":"secret1"},"Accept":"application/json"}'),
    '{"Cookie":[redacted],"Accept":"application/json"}',
  )
  // Punctuated/spaced JSON sibling keys and headers embedded inside JSON string values preserve sibling boundaries.
  assert.equal(
    sanitizedText('{"Cookie":null,"http.status":401,"Authorization":\n  "Basic exampleHidden"}'),
    '{"Cookie":[redacted],"http.status":401,"Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"Cookie":null,"request id":1,"password":\n  "mysecret"}'),
    '{"Cookie":[redacted],"request id":1,"password":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"message":"Cookie: a=one; sid=secret2","Authorization":\n  "Basic exampleHidden"}'),
    '{"message":"Cookie: [redacted]","Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"message":"Authorization: Digest username=\\"alice\\", response=\\"secret\\"","status":401}'),
    '{"message":"Authorization: [redacted]","status":401}',
  )
  assert.equal(
    sanitizedText('{"message":"Cookie: name=O\'Brien","Authorization":\n  "Basic exampleHidden"}'),
    '{"message":"Cookie: [redacted]","Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"message":"Authorization: can\'t parse","Authorization":\n  "Basic dXNlcjpwYXNz"}'),
    '{"message":"Authorization: [redacted]","Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"message":"Cookie:","Authorization":\n  "Basic exampleHidden"}'),
    '{"message":"Cookie:","Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"message":"password:","Authorization":\n  "Basic exampleHidden"}'),
    '{"message":"password:","Authorization":\n  [redacted]}',
  )
  assert.equal(
    sanitizedText('{"logs":["ok","Cookie: a=1; sid=secret2"],"Authorization":\n  "Basic exampleHidden"}'),
    '{"logs":["ok","Cookie: [redacted]"],"Authorization":\n  [redacted]}',
  )
  // Line breaks before sibling colons (LF and CRLF) and multiline composite header values.
  for (const eol of ['\n', '\r\n']) {
    assert.equal(
      sanitizedText(`{"Cookie":null,"Authorization"${eol}  : "Basic exampleHidden"}`),
      `{"Cookie":[redacted],"Authorization"${eol}  : [redacted]}`,
    )
    assert.equal(
      sanitizedText(`{"message":"Cookie: a=1","password"${eol}  : "exampleHidden"}`),
      `{"message":"Cookie: [redacted]","password"${eol}  : [redacted]}`,
    )
  }
  assert.equal(
    sanitizedText('{"Cookie":{"theme":"dark","session":\n  "exampleHidden"},"status":200}'),
    '{"Cookie":[redacted],"status":200}',
  )
  assert.equal(
    sanitizedText('{\n  "Set-Cookie": [\n    "sid=exampleHidden; HttpOnly",\n    "csrf=exampleHidden2; Path=/"\n  ],\n  "status": 200\n}'),
    '{\n  "Set-Cookie": [redacted],\n  "status": 200\n}',
  )
  assert.equal(
    sanitizedText('Cookie: {broken; sid=secret2\nHost: example.test\nBody: {"ok":true}'),
    'Cookie: [redacted]\nHost: example.test\nBody: {"ok":true}',
  )
  // JavaScript identifier sibling keys ($id, Unicode café, numeric keys) preserve siblings and mask following secrets.
  assert.equal(
    sanitizedText('log: { Cookie: null, $id: 1, password:\n  "exampleHidden" }'),
    'log: { Cookie: [redacted], $id: 1, password:\n  [redacted] }',
  )
  assert.equal(
    sanitizedText('log: { Cookie: null, café: 1, password:\n  "exampleHidden" }'),
    'log: { Cookie: [redacted], café: 1, password:\n  [redacted] }',
  )
  assert.equal(
    sanitizedText('log: { Cookie: null, 0: "ok", password:\n  "exampleHidden" }'),
    'log: { Cookie: [redacted], 0: "ok", password:\n  [redacted] }',
  )

  // Empty header lines and newline handoffs (LF and CRLF, including compact headers without space after colon).
  assert.equal(sanitizedText('Authorization:\nAccept: application/json'), 'Authorization:\nAccept: application/json')
  assert.equal(sanitizedText('Authorization:\r\nAccept: application/json'), 'Authorization:\r\nAccept: application/json')
  assert.equal(sanitizedText('Authorization:\n"Accept": "application/json"'), 'Authorization:\n"Accept": "application/json"')
  assert.equal(sanitizedText('Authorization:\n"Cookie": "a=1; b=secret2"'), 'Authorization:\n"Cookie": [redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\nAuthorization: Basic dXNlcjpwYXNz'), 'X-Api-Key:\r\nAuthorization: [redacted]')
  assert.equal(sanitizedText('X-Api-Key:\nAuthorization: Basic dXNlcjpwYXNz'), 'X-Api-Key:\nAuthorization: [redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\nAuthorization:Basic exampleHidden'), 'X-Api-Key:\r\nAuthorization:[redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\nCookie:a=one; sid=exampleHidden'), 'X-Api-Key:\r\nCookie:[redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\nSet-Cookie:sid=exampleHidden; Path=/'), 'X-Api-Key:\r\nSet-Cookie:[redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\nProxy-Authorization:Basic exampleHidden'), 'X-Api-Key:\r\nProxy-Authorization:[redacted]')

  // Next-line values (including base64 = padding, folded headers, assignments, and colon values under generic fields).
  assert.equal(sanitizedText('password:\n  MySecret123='), 'password:\n  [redacted]')
  assert.equal(sanitizedText('X-Api-Key:\r\n  x4Auth9Pn6o='), 'X-Api-Key:\r\n  [redacted]')
  assert.equal(sanitizedText('Authorization=\n  x4Auth9Pn6o='), 'Authorization=\n  [redacted]')
  assert.equal(sanitizedText('Authorization:\n  dXNlcjpwYXNz'), 'Authorization:\n  [redacted]')
  assert.equal(sanitizedText('Authorization=\n  dXNlcjpwYXNz'), 'Authorization=\n  [redacted]')
  assert.equal(sanitizedText('Authorization:\n  user:secretpass'), 'Authorization:\n  [redacted]')
  assert.equal(sanitizedText('password:\n  abc:secretdef'), 'password:\n  [redacted]')
  assert.equal(sanitizedText('Cookie:\n  sid=abc; b=secret2'), 'Cookie:\n  [redacted]')
  assert.equal(sanitizedText('Cookie:\n  session=abc; sid=secret2'), 'Cookie:\n  [redacted]')
  assert.equal(sanitizedText('Cookie:\n  "a"=1; sid=secret2'), 'Cookie:\n  [redacted]')

  // URL query parameters keep query boundaries instead of redacting the rest of the line.
  const authUrl = sanitizedText('Request failed https://example.test/?authorization=secret&q=search at main.js:42')
  assert.ok(!authUrl.includes('secret'), authUrl)
  assert.ok(authUrl.includes('&q=search at main.js:42'), authUrl)
  const cookieUrl = sanitizedText('Request failed https://example.test/?cookie=secret&q=search at main.js:42')
  assert.ok(!cookieUrl.includes('secret'), cookieUrl)
  assert.ok(cookieUrl.includes('&q=search at main.js:42'), cookieUrl)
})

test('input limits preserve redaction when cuts cross credentials and URL userinfo', () => {
  const padding = ' '.repeat(MAX_TELEMETRY_TEXT - 35)
  for (const tail of ['token="boundary-secret with spaces'.repeat(10), "password='boundary-secret with spaces".repeat(10),
    'Bearer boundary-secret'.repeat(10), 'Authorization: Basic boundary-secret'.repeat(10),
    'Cookie: a=1; sid=boundary-secret'.repeat(10), 'https://user:boundary-secret'.repeat(10) + '@example.test/',
    'https://example.test/?token=boundary-secret'.repeat(10)]) {
    const result = sanitizedText(padding + tail)
    assert.ok(result.length <= MAX_TELEMETRY_TEXT)
    assert.ok(!result.includes('boundary-secret'), result.slice(-100))
  }
  // Truncated multiline Cookie object (cutting either the closing brace or the following sibling key) and Set-Cookie array.
  const objStart = '{"Cookie":{"theme":"dark","session":\n  "exampleHidden","prefs":"'
  const objEnd = '"},"status":200}'
  for (const totalLength of [MAX_TELEMETRY_TEXT, MAX_TELEMETRY_TEXT + 8, MAX_TELEMETRY_TEXT + 18]) {
    const input = objStart + 'x'.repeat(totalLength - objStart.length - objEnd.length) + objEnd
    const result = sanitizedText(input)
    assert.ok(result.length <= MAX_TELEMETRY_TEXT)
    assert.ok(!result.includes('exampleHidden'), `len=${totalLength}: ${result.slice(0, 120)}`)
  }
  const arrStart = '{\n  "Set-Cookie": [\n    "sid=exampleHidden; HttpOnly",\n    "'
  const arrEnd = '"\n  ],\n  "status": 200\n}'
  for (const totalLength of [MAX_TELEMETRY_TEXT, MAX_TELEMETRY_TEXT + 10, MAX_TELEMETRY_TEXT + 30]) {
    const input = arrStart + 'x'.repeat(totalLength - arrStart.length - arrEnd.length) + arrEnd
    const result = sanitizedText(input)
    assert.ok(result.length <= MAX_TELEMETRY_TEXT)
    assert.ok(!result.includes('exampleHidden'), `array len=${totalLength}: ${result.slice(0, 120)}`)
  }
  assert.equal(sanitizedUrl(`https://user:${'password-secret'.repeat(1000)}@example.test/`), '[redacted oversized URL]')
  for (const name of ['Location', 'Content-Location', 'Referer', 'Refresh', 'Link', 'X-Diagnostic']) {
    const value = name === 'X-Diagnostic' ? padding + 'https://user:boundary-secret'.repeat(10)
      : '/callback?token=header-secret' + 'a'.repeat(200000)
    const result = sanitizedHeaders({ [name]: [value] })[name]![0]!
    assert.ok(!result.includes('-secret'), name)
    assert.ok(result.length <= MAX_TELEMETRY_TEXT, name)
  }
})

test('large word, base64 and malformed header inputs finish within a bounded child process', () => {
  const moduleUrl = new URL('./browser-privacy.js', import.meta.url).href
  const script = `
    import assert from 'node:assert/strict';
    import { performance } from 'node:perf_hooks';
    import { sanitizedText, sanitizedHeaders, MAX_TELEMETRY_TEXT } from ${JSON.stringify(moduleUrl)};
    const start = performance.now();
    for (const value of ['a'.repeat(200000), 'password'.repeat(25000), 'data:image/png;base64,' + 'A'.repeat(200000)]) {
      assert.ok(sanitizedText(value).length <= MAX_TELEMETRY_TEXT);
      assert.ok(sanitizedHeaders({'X-Diagnostic': value})['X-Diagnostic'].length <= MAX_TELEMETRY_TEXT);
    }
    assert.equal(sanitizedHeaders({Link: '<'.repeat(8192)}).Link.length, 8192);
    assert.ok(sanitizedHeaders({Link: '<'.repeat(200000)}).Link.length <= MAX_TELEMETRY_TEXT);
    assert.ok(performance.now() - start < 1000, 'redaction exceeded its processing budget');
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { timeout: 8000, encoding: 'utf8', windowsHide: true })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
})
