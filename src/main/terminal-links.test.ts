import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LOGICAL_LINE_ROWS,
  Osc8LinkFilter,
  REJECTED_OSC8_URI,
  buildLogicalLine,
  formatTerminalLinkPreview,
  isSupportedOsc8Payload,
  parseTerminalHyperlink,
  scanLineForLinks,
  type BufferLineLike,
} from '../renderer/terminal-links.js'

test('OSC 8 file destinations resolve as paths with optional source locations', () => {
  assert.deepEqual(parseTerminalHyperlink('README.md'), { type: 'path', text: 'README.md' })
  assert.deepEqual(parseTerminalHyperlink('src/app.ts#L42-L44'), { type: 'path', text: 'src/app.ts', line: 42 })
  assert.deepEqual(parseTerminalHyperlink('docs/My%20Guide%23draft.md:12:3'), {
    type: 'path', text: 'docs/My Guide#draft.md', line: 12, column: 3,
  })
  assert.deepEqual(parseTerminalHyperlink(String.raw`D:\repo\app.ts`), { type: 'path', text: String.raw`D:\repo\app.ts` })
  assert.equal(formatTerminalLinkPreview({ type: 'url', text: 'https://example.com/docs' }), 'https://example.com/docs')
  assert.equal(formatTerminalLinkPreview({ type: 'path', text: 'src/app.ts', line: 42 }), 'src/app.ts:42')
  assert.equal(formatTerminalLinkPreview({ type: 'path', text: 'src/app.ts', line: 42, column: 7 }), 'src/app.ts:42:7')
})

test('opt-in rejected OSC 8 marker retains the span even across split and oversized sequences', () => {
  const filter = new Osc8LinkFilter(true)
  const marker = `\u001b]8;;${REJECTED_OSC8_URI}\u001b\\`
  assert.equal(filter.filter('\u001b]8;;file://server/'), '')
  assert.equal(filter.filter('share\u0007label\u001b]8;;\u0007'), `${marker}label\u001b]8;;\u0007`)
  assert.equal(filter.filter('\u009d8'), '')
  assert.equal(filter.filter(';;javascript:alert(1)\u009clabel\u009d8;;\u009c'), `${marker}label\u009d8;;\u009c`)
  assert.equal(filter.filter('\u001b]8;;' + 'x'.repeat(20_000)), '')
  assert.equal(filter.filter('\u001b\\label'), `${marker}label`)
})

test('link-heavy history scans both OSC 8 opener forms in linear time', () => {
  const esc = '\u001b]8;;https://github.com/org/repo/pull/1\u001b\\PR\u001b]8;;\u001b\\'
  const c1 = '\u009d8;;https://github.com/org/repo/pull/2\u009cPR\u009d8;;\u009c'
  for (const opener of [esc, c1]) {
    const history = (opener.repeat(60) + '\n').repeat(500)
    const start = performance.now()
    assert.equal(new Osc8LinkFilter(true).filter(history), history)
    assert.ok(performance.now() - start < 1500, 'one absent opener form must not rescan every history suffix')
  }
})

test('OSC 8 URLs keep their destination and unsupported protocols stay outside the link handlers', () => {
  const url = 'https://example.com/docs?q=1#L42'
  assert.deepEqual(parseTerminalHyperlink(url), { type: 'url', text: url })
  for (const uri of ['#heading', 'javascript:alert(1)', 'data:text/html,test', 'file://server/share',
    '//server/share', '%5C%5Cserver%5Cshare', 'src/%00file.ts']) {
    assert.equal(parseTerminalHyperlink(uri), null, uri)
    assert.equal(isSupportedOsc8Payload(`id=1;${uri}`), false, uri)
  }
  assert.equal(isSupportedOsc8Payload(';'), true, 'closing OSC 8 passes through')
  assert.equal(isSupportedOsc8Payload('id=1;README.md'), true)
})

test('Osc8LinkFilter strips unsupported OSC 8 destinations across chunks without bleeding prior links', () => {
  const filter = new Osc8LinkFilter()
  const supported = '\u001b]8;id=1;README.md\u001b\\Read\u001b]8;;\u001b\\'
  assert.equal(filter.filter(supported), supported)

  // Unsupported file:// opener becomes a close sequence so the visible path stays plain text for scanLineForLinks.
  const overlapping = '\u001b]8;id=copilot;file://server/share\u001b\\src/app.ts\u001b]8;;\u001b\\'
  assert.equal(filter.filter(overlapping), '\u001b]8;;\u001b\\src/app.ts\u001b]8;;\u001b\\')
  assert.deepEqual(scanLineForLinks('src/app.ts').map((link) => link.text), ['src/app.ts'])

  // An unclosed valid link followed directly by an unsupported link closes cleanly instead of bleeding into the next label.
  const adjacent = '\u001b]8;;README.md\u001b\\Read\u001b]8;;javascript:alert(1)\u001b\\Bad\u001b]8;;\u001b\\'
  assert.equal(filter.filter(adjacent), '\u001b]8;;README.md\u001b\\Read\u001b]8;;\u001b\\Bad\u001b]8;;\u001b\\')

  // Split across PTY chunk boundaries (including mid-prefix and BEL terminator).
  assert.equal(filter.filter('before \u001b]'), 'before ')
  assert.equal(filter.filter('8;;file://ser'), '')
  assert.equal(filter.filter('ver/share\u0007src/app.ts\u001b]8;;\u0007'), '\u001b]8;;\u001b\\src/app.ts\u001b]8;;\u0007')
})

test('scanLineForLinks finds absolute macOS and Linux paths, without their location or a lone folder', () => {
  const texts = (line: string): string[] => scanLineForLinks(line).map((link) => link.text)
  assert.deepEqual(texts('error at /home/me/app/src/main.ts:12:4'), ['/home/me/app/src/main.ts'])
  assert.deepEqual(texts('see /usr/bin/git.'), ['/usr/bin/git'])
  assert.deepEqual(texts('and/or /tmp only'), [], 'neither "and/or" nor a single name')
  assert.deepEqual(texts('`/Users/me/My Project/file.ts`'), ['/Users/me/My Project/file.ts'])
  assert.deepEqual(texts('https://example.com/a/b'), ['https://example.com/a/b'], 'a URL stays one link')
})

test('scanLineForLinks finds a bare https URL and trims trailing punctuation', () => {
  const links = scanLineForLinks('See https://github.com/github/copilot-cli/issues/42.')
  assert.equal(links.length, 1)
  assert.equal(links[0]?.type, 'url')
  assert.equal(links[0]?.text, 'https://github.com/github/copilot-cli/issues/42')
})

test('scanLineForLinks preserves a URL whose path legitimately ends with a balanced paren', () => {
  const links = scanLineForLinks('https://en.wikipedia.org/wiki/Function_(mathematics)')
  assert.equal(links.length, 1)
  assert.equal(links[0]?.text, 'https://en.wikipedia.org/wiki/Function_(mathematics)')
})

test('scanLineForLinks strips only the wrapping sentence parenthesis, not the URL\'s own', () => {
  const links = scanLineForLinks('(see https://en.wikipedia.org/wiki/Function_(mathematics))')
  assert.equal(links.length, 1)
  assert.equal(links[0]?.text, 'https://en.wikipedia.org/wiki/Function_(mathematics)')
})

test('scanLineForLinks preserves an IPv6 host bracket', () => {
  const links = scanLineForLinks('Listening on https://[::1]:8443/health')
  assert.equal(links.length, 1)
  assert.equal(links[0]?.text, 'https://[::1]:8443/health')
})

test('scanLineForLinks treats a quoted path with spaces as one link', () => {
  const links = scanLineForLinks(String.raw`Running "C:\Program Files\Git\bin\git.exe" --version`)
  assert.equal(links.length, 1)
  assert.equal(links[0]?.type, 'path')
  assert.equal(links[0]?.text, String.raw`C:\Program Files\Git\bin\git.exe`)
})

test('scanLineForLinks strips a trailing line:column location suffix from a path', () => {
  const links = scanLineForLinks(String.raw`C:\repo\src\main.ts:42:7 - error TS2322`)
  assert.equal(links.length, 1)
  assert.equal(links[0]?.text, String.raw`C:\repo\src\main.ts`)
})

test('scanLineForLinks preserves spaces in backtick-delimited file links', () => {
  const path = String.raw`C:\repo\folder with spaces\file.txt`
  const line = 'See `' + path + ':42:7` for details'
  const links = scanLineForLinks(line)
  assert.deepEqual(links, [{ type: 'path', text: path, start: 4, end: line.indexOf(' for details'), line: 42, column: 7 }])
  assert.deepEqual(scanLineForLinks('`./folder with spaces/file.txt`').map(link => link.text), ['./folder with spaces/file.txt'])
})

test('a path link keeps the line and column it points at', () => {
  const where = (line: string): unknown => scanLineForLinks(line).map(({ text, line, column }) => ({ text, line, column }))
  assert.deepEqual(where('src/app.ts:42:7 - error TS2322'), [{ text: 'src/app.ts', line: 42, column: 7 }], 'a bare relative path')
  assert.deepEqual(where('at src/app.ts:42.'), [{ text: 'src/app.ts', line: 42, column: undefined }])
  assert.deepEqual(where('src/app.ts(12,5): error TS1005'), [{ text: 'src/app.ts', line: 12, column: 5 }], 'the compiler form')
  assert.deepEqual(where(String.raw`"C:\My Repo\src\app.ts:9:3" failed`), [{ text: String.raw`C:\My Repo\src\app.ts`, line: 9, column: 3 }], 'a quoted Windows path with spaces')
  assert.deepEqual(where(String.raw`C:\repo\src\main.ts:42:7`), [{ text: String.raw`C:\repo\src\main.ts`, line: 42, column: 7 }])
  assert.deepEqual(where('/home/me/app/src/main.ts:12:4'), [{ text: '/home/me/app/src/main.ts', line: 12, column: 4 }])
  assert.deepEqual(where('see src/app.ts for details'), [{ text: 'src/app.ts', line: undefined, column: undefined }])
})

test('unquoted path ranges include valid locations and exclude surrounding punctuation', () => {
  for (const [line, clickable] of [
    ['at src/app.ts:42.', 'src/app.ts:42'],
    ['(./src/app.ts:42:7)', './src/app.ts:42:7'],
    ['src/app.ts(12,5): error', 'src/app.ts(12,5)'],
    ['(./src/app.ts(12,5))', './src/app.ts(12,5)'],
    ['src/app.ts:0', 'src/app.ts'],
    ['src/app.ts(0,5)', 'src/app.ts'],
  ] as const) {
    const [link] = scanLineForLinks(line)
    assert.ok(link, line)
    assert.equal(line.slice(link.start, link.end), clickable, line)
  }
})

test('scanLineForLinks keeps a backtick-delimited URL on the URL handler', () => {
  assert.deepEqual(scanLineForLinks('See `https://example.com/path`').map(({ type, text }) => ({ type, text })), [
    { type: 'url', text: 'https://example.com/path' },
  ])
})

test('inline-code commands retain their embedded file links', () => {
  for (const command of ['node dist/src/cli/cli.js', 'cat ./src/main.ts', 'git diff src/main.ts']) {
    const expected = command.slice(command.lastIndexOf(' ') + 1)
    assert.deepEqual(scanLineForLinks('Run `' + command + '` first').map(link => link.text), [expected])
  }
  assert.deepEqual(scanLineForLinks('`node "./folder name/app.js"`').map(link => link.text), ['./folder name/app.js'])
})

test('inline-code globs, branch names and fractions do not become file links', () => {
  for (const text of ['src/**/*.ts', 'git push origin/main', '1/2']) {
    assert.deepEqual(scanLineForLinks('`' + text + '`'), [], text)
  }
})

test('scanLineForLinks finds an absolute Windows path', () => {
  const links = scanLineForLinks(String.raw`Wrote C:\Users\dev\project\build\icon.png`)
  assert.equal(links.length, 1)
  assert.equal(links[0]?.type, 'path')
  assert.equal(links[0]?.text, String.raw`C:\Users\dev\project\build\icon.png`)
})

test('scanLineForLinks finds a bare relative path with an extension', () => {
  const links = scanLineForLinks(String.raw`dist\src\renderer\app.js 1.6mb`)
  assert.equal(links.length, 1)
  assert.equal(links[0]?.text, String.raw`dist\src\renderer\app.js`)
})

test('scanLineForLinks does not match ordinary prose', () => {
  assert.deepEqual(scanLineForLinks('Do you trust the files in this folder?'), [])
})

test('scanLineForLinks does not double-count a path inside a URL', () => {
  const links = scanLineForLinks('https://example.test/a/b/c.txt for details')
  assert.equal(links.length, 1)
  assert.equal(links[0]?.type, 'url')
})

function asciiLine(text: string, isWrapped = false): BufferLineLike {
  return {
    isWrapped,
    getCell: (column) => column < text.length ? { getChars: () => text[column]!, getWidth: () => 1 } : undefined,
  }
}

test('buildLogicalLine maps a wide character before a link to the correct cells', () => {
  const cells = [
    { chars: '界', width: 2 },
    { chars: '', width: 0 },
    { chars: ' ', width: 1 },
    ...'https://example.test'.split('').map((char) => ({ chars: char, width: 1 })),
  ]
  const line: BufferLineLike = {
    isWrapped: false,
    getCell: (column) => cells[column] ? { getChars: () => cells[column]!.chars, getWidth: () => cells[column]!.width } : undefined,
  }
  const logical = buildLogicalLine((row) => (row === 0 ? line : undefined), 40, 0)
  assert.equal(logical.text, '界 https://example.test')

  const link = scanLineForLinks(logical.text)[0]
  assert.equal(link?.text, 'https://example.test')
  assert.deepEqual(logical.cells[link!.start], { row: 0, column: 3, width: 1 })
  assert.deepEqual(logical.cells[link!.end - 1], { row: 0, column: 22, width: 1 })
})

test('buildLogicalLine reassembles and maps a URL across a soft wrap', () => {
  const rowOne = asciiLine('See https://example.c', false)
  const rowTwo = asciiLine('om/very/long/path', true)
  const getLine = (row: number): BufferLineLike | undefined => (row === 0 ? rowOne : row === 1 ? rowTwo : undefined)

  const logicalFromRowOne = buildLogicalLine(getLine, 22, 0)
  const logicalFromRowTwo = buildLogicalLine(getLine, 22, 1)
  assert.equal(logicalFromRowOne.text, 'See https://example.com/very/long/path')
  assert.equal(logicalFromRowTwo.text, logicalFromRowOne.text)

  const link = scanLineForLinks(logicalFromRowTwo.text)[0]
  assert.equal(link?.text, 'https://example.com/very/long/path')
  assert.deepEqual(logicalFromRowTwo.cells[link!.start], { row: 0, column: 4, width: 1 })
  assert.deepEqual(logicalFromRowTwo.cells[link!.end - 1], { row: 1, column: 16, width: 1 })
})

test('buildLogicalLine skips xterm padding before a wide character on either wrapped row', () => {
  const first = {
    isWrapped: false,
    getCell: (column: number) => ({ getChars: () => 'abc'[column] ?? '', getWidth: () => 1 }),
  }
  const second: BufferLineLike = {
    isWrapped: true,
    getCell: (column) => column < 2 ? { getChars: () => column === 0 ? '界' : '', getWidth: () => column === 0 ? 2 : 0 } : undefined,
  }
  const lines = [first, second]
  for (const clickedRow of [0, 1]) {
    const logical = buildLogicalLine((row) => lines[row], 4, clickedRow)
    assert.equal(logical.text, 'abc界')
    assert.equal(logical.cells.length, logical.text.length)
    assert.deepEqual(logical.cells[3], { row: 1, column: 0, width: 2 })
  }

  const displayed = (firstRow: BufferLineLike, secondRow: BufferLineLike, clickedRow = 0) => {
    const rows = [firstRow, secondRow]
    return buildLogicalLine((row) => rows[row], 4, clickedRow).text
  }
  assert.equal(displayed(asciiLine('abc '), second), 'abc 界', 'preserves a printed space before a wide character')
  assert.equal(displayed(first, asciiLine('d', true)), 'abc d', 'preserves an empty cell before a narrow character')
  const hardBreak = { ...second, isWrapped: false }
  assert.equal(displayed(first, hardBreak), 'abc ', 'preserves the end of a hard-broken row')
  assert.equal(displayed(first, hardBreak, 1), '界', 'starts a new logical line at a hard break')
})

test('buildLogicalLine maps a wide character inside a link to its full display width', () => {
  const cells = [
    { chars: 'C', width: 1 },
    { chars: ':', width: 1 },
    { chars: '\\', width: 1 },
    { chars: '界', width: 2 },
    { chars: '', width: 0 },
    { chars: '\\', width: 1 },
    ...'file.txt'.split('').map((char) => ({ chars: char, width: 1 })),
  ]
  const line: BufferLineLike = {
    isWrapped: false,
    getCell: (column) => cells[column] ? { getChars: () => cells[column]!.chars, getWidth: () => cells[column]!.width } : undefined,
  }
  const logical = buildLogicalLine((row) => (row === 0 ? line : undefined), 20, 0)
  assert.equal(logical.text, String.raw`C:\界\file.txt`)

  const link = scanLineForLinks(logical.text)[0]
  assert.equal(link?.text, String.raw`C:\界\file.txt`)
  assert.deepEqual(logical.cells[link!.start], { row: 0, column: 0, width: 1 })
  assert.deepEqual(logical.cells[link!.end - 1], { row: 0, column: 13, width: 1 })
  assert.deepEqual(logical.cells[3], { row: 0, column: 3, width: 2 })
})

test('ratios, versions and dates written with slashes are not paths; a path with numbers in it still is', () => {
  const texts = (line: string): string[] => scanLineForLinks(line).map((link) => link.text)
  for (const line of ['score 3.5/4.0 done', 'from v1.2/3.4 up', 'due 10/11/2026.5', 'ratio 16/9.0', '1.0/2.0/3.0']) assert.deepEqual(texts(line), [], line)
  assert.deepEqual(texts('see 2024/report.txt'), ['2024/report.txt'])
  assert.deepEqual(texts('lib/libfoo.so.1 loaded'), ['lib/libfoo.so.1'])
  assert.deepEqual(texts('build/1.2/app.js:3'), ['build/1.2/app.js'])
  assert.deepEqual(texts('./3.5/4.0'), ['./3.5/4.0'], 'an explicit relative path is a path whatever its names')
  // The same in inline code.
  for (const line of ['use `3.5/4.0` here', 'from `v1.2/3.4`', '`10/11/2026.5`']) assert.deepEqual(texts(line), [], line)
  assert.deepEqual(texts('`./3.5/4.0`'), ['./3.5/4.0'])
  assert.deepEqual(texts('`build/1.2/app.js`'), ['build/1.2/app.js'])
  assert.deepEqual(texts('C:\\1\\2.0'), ['C:\\1\\2.0'])
})

test('a bare path is still found after punctuation, and not from the middle of a name', () => {
  const texts = (line: string): string[] => scanLineForLinks(line).map((link) => link.text)
  assert.deepEqual(texts('--config=dist/app.js'), ['dist/app.js'])
  assert.deepEqual(texts('(src/main/main.ts:12)'), ['src/main/main.ts'])
  assert.deepEqual(texts('error in src\\renderer\\App.tsx(4,2): bad'), ['src\\renderer\\App.tsx'])
  assert.deepEqual(texts('@scope/pkg/index.js'), ['scope/pkg/index.js'])
  assert.deepEqual(texts('see /usr/bin/git and C:\\Windows\\notepad.exe'), ['/usr/bin/git', 'C:\\Windows\\notepad.exe'])
  assert.deepEqual(texts('a/b/c/app.js'), ['a/b/c/app.js'], 'one link from the start of the path, not one from each folder')
})

test('scanning a long line with no separators, or a link followed by many brackets, stays fast', () => {
  const timed = (line: string): number => { const started = performance.now(); scanLineForLinks(line); return performance.now() - started }
  // 200,000 characters: about a quarter of a minute before, when every character restarted a scan to the end of the run.
  // The last two have separators and no file extension: every separator was a place to start again.
  for (const run of ['a'.repeat(200_000), 'A1b2C3d4'.repeat(25_000), `${'f'.repeat(100_000)} ${'0'.repeat(100_000)}`,
    'a/'.repeat(100_000), `${'A'.repeat(63)}/`.repeat(3_125), 'ab\\'.repeat(60_000),
    `docs/${'word '.repeat(40_000)}`, `C:\\${'word '.repeat(40_000)}`, 'a/b '.repeat(50_000)]) {
    const elapsed = Math.min(timed(run), timed(run))
    assert.ok(elapsed < 500, `${run.slice(0, 8)}… took ${Math.round(elapsed)} ms`)
  }
  const brackets = `https://example.com/a${')'.repeat(100_000)}`
  const elapsed = Math.min(timed(brackets), timed(brackets))
  assert.ok(elapsed < 500, `brackets took ${Math.round(elapsed)} ms`)
  assert.equal(scanLineForLinks(brackets)[0]?.text, 'https://example.com/a')
  assert.equal(scanLineForLinks('https://en.wikipedia.org/wiki/Function_(mathematics)).')[0]?.text, 'https://en.wikipedia.org/wiki/Function_(mathematics)')
})

test('OSC 8 local file:// URIs decode spaces, drive letters, and locations while rejecting remote/UNC/device targets', () => {
  assert.deepEqual(parseTerminalHyperlink('file:///D:/repo/my%20file.md'), { type: 'path', text: 'D:/repo/my file.md' })
  assert.deepEqual(parseTerminalHyperlink('file:///D:/repo/my%20file.md#L10-L20'), {
    type: 'path', text: 'D:/repo/my file.md', line: 10,
  })
  assert.deepEqual(parseTerminalHyperlink('file:///D:/repo/my%20file.md:12:3'), {
    type: 'path', text: 'D:/repo/my file.md', line: 12, column: 3,
  })
  assert.deepEqual(parseTerminalHyperlink('file:///D:/repo/my file.md'), { type: 'path', text: 'D:/repo/my file.md' })
  assert.deepEqual(parseTerminalHyperlink('file:///C%3A/repo/my%20file.md'), { type: 'path', text: 'C:/repo/my file.md' })
  assert.deepEqual(parseTerminalHyperlink('file://localhost/D:/repo/my%20file.md'), { type: 'path', text: 'D:/repo/my file.md' })
  assert.deepEqual(parseTerminalHyperlink('file://LOCALHOST/Users/me/my%20file.md#L5'), {
    type: 'path', text: '/Users/me/my file.md', line: 5,
  })
  assert.deepEqual(parseTerminalHyperlink('file:///Users/me/my%20file.md'), { type: 'path', text: '/Users/me/my file.md' })
  assert.deepEqual(parseTerminalHyperlink('file:///D:/repo/100%%20done.md'), { type: 'path', text: 'D:/repo/100% done.md' })
  assert.deepEqual(parseTerminalHyperlink('docs/100%%20done.md'), { type: 'path', text: 'docs/100% done.md' })
  assert.equal(isSupportedOsc8Payload('id=1;file:///D:/repo/my%20file.md#L10'), true)

  for (const uri of [
    'file://server/share/a.txt',
    'file://user@localhost/Users/me/a.txt',
    'file://localhost:80/Users/me/a.txt',
    'file://localhost.evil/Users/me/a.txt',
    'file:////server/share/a.txt',
    'file:///\\\\server\\share\\a.txt',
    'file:///%5C%5Cserver%5Cshare%5Ca.txt',
    'file:///%2Fserver/share/a.txt',
    'file:///%3F%3F/C:/secret.txt',
    '/%3F%3F/C:/secret.txt',
    'file:///C:',
    'file:///C%3A',
    'file:///D:/repo/%00file.md',
  ]) {
    assert.equal(parseTerminalHyperlink(uri), null, uri)
    assert.equal(isSupportedOsc8Payload(`id=1;${uri}`), false, uri)
  }
})

test('scanLineForLinks decodes plain-text, quoted, and backtick local file:// URIs and suppresses remote file:// spans', () => {
  assert.deepEqual(
    scanLineForLinks('See file:///D:/repo/my%20file.md#L10-L20.').map(({ type, text, line, start, end }) => ({
      type, text, line, raw: 'See file:///D:/repo/my%20file.md#L10-L20.'.slice(start, end),
    })),
    [{ type: 'path', text: 'D:/repo/my file.md', line: 10, raw: 'file:///D:/repo/my%20file.md#L10-L20' }],
  )
  assert.deepEqual(
    scanLineForLinks('Open file:///Users/me/my%20file.md for details').map(({ text }) => text),
    ['/Users/me/my file.md'],
  )
  assert.deepEqual(
    scanLineForLinks('Open file://localhost/D:/repo/my%20file.md:8:2').map(({ text, line, column }) => ({ text, line, column })),
    [{ text: 'D:/repo/my file.md', line: 8, column: 2 }],
  )
  assert.deepEqual(
    scanLineForLinks('Open "file:///D:/repo/my file.md" and `file:///Users/me/my notes.md#L4`').map(({ text, line }) => ({ text, line })),
    [
      { text: 'D:/repo/my file.md', line: undefined },
      { text: '/Users/me/my notes.md', line: 4 },
    ],
  )
  assert.deepEqual(
    scanLineForLinks('Unencoded file:///D:/repo/my file.md here').map(({ text }) => text),
    ['D:/repo/my file.md'],
  )
  assert.deepEqual(
    scanLineForLinks('Unencoded file:///D:/repo/my file.md#L10-L20.').map(({ text, line }) => ({ text, line })),
    [{ text: 'D:/repo/my file.md', line: 10 }],
  )
  assert.deepEqual(
    scanLineForLinks('See file:///D:/repo/archive.7z notes.md').map(({ text }) => text),
    ['D:/repo/archive.7z'],
  )
  for (const line of [
    'Ignore file://server/share/a.txt here',
    'Ignore "file://server/share/a.txt" here',
    'Ignore `file://server/share/a.txt` here',
    'Ignore file:////server/share/a.txt here',
    'Ignore file:///%3F%3F/C:/secret.txt here',
  ]) {
    assert.deepEqual(scanLineForLinks(line), [], line)
  }
})

test('scanLineForLinks detects backtick-delimited relative paths with spaces while keeping commands intact', () => {
  const where = (line: string): unknown => scanLineForLinks(line).map(({ text, line, column }) => ({ text, line, column }))
  assert.deepEqual(where('See `docs/my notes.md` here'), [{ text: 'docs/my notes.md', line: undefined, column: undefined }])
  assert.deepEqual(where('See `docs/my notes.md:42:7` here'), [{ text: 'docs/my notes.md', line: 42, column: 7 }])
  assert.deepEqual(where('See `docs/sub dir/my notes.md(12,5)`'), [{ text: 'docs/sub dir/my notes.md', line: 12, column: 5 }])
  assert.deepEqual(where('See `docs/Report - Final.pdf`'), [{ text: 'docs/Report - Final.pdf', line: undefined, column: undefined }])
  assert.deepEqual(where('See `docs/v1.0 notes.md`'), [{ text: 'docs/v1.0 notes.md', line: undefined, column: undefined }])
  assert.deepEqual(where('See `docs/笔记 1.md`'), [{ text: 'docs/笔记 1.md', line: undefined, column: undefined }])

  // Negative cases: commands, flags, multi-file arguments, and embedded path roots stay split cleanly.
  assert.deepEqual(scanLineForLinks('`scripts/run.sh foo.txt`').map((link) => link.text), ['scripts/run.sh'])
  assert.deepEqual(scanLineForLinks('`video/a.mp4 video/b.mp4`').map((link) => link.text), ['video/a.mp4', 'video/b.mp4'])
  assert.deepEqual(scanLineForLinks('`video/a.7z video/b.7z`').map((link) => link.text), ['video/a.7z', 'video/b.7z'])
  assert.deepEqual(scanLineForLinks('`src/a.ts src/b.ts`').map((link) => link.text), ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(scanLineForLinks('`bin/tool --config app.json`'), [])
  assert.deepEqual(scanLineForLinks('`bin/python 3.12`'), [])
  assert.deepEqual(scanLineForLinks('`scripts/check 1.2`'), [])
  assert.deepEqual(scanLineForLinks('`origin/main 2.0`'), [])
  assert.deepEqual(scanLineForLinks('`scripts/run ./src/app.ts`').map((link) => link.text), ['./src/app.ts'])
  assert.deepEqual(scanLineForLinks('`bin/open /tmp/a.txt`').map((link) => link.text), ['/tmp/a.txt'])
  assert.deepEqual(scanLineForLinks('`bin/cat C:\\repo\\a.txt`').map((link) => link.text), [String.raw`C:\repo\a.txt`])
  // Embedded spaced paths inside inline-code commands or angle brackets stay clickable.
  assert.deepEqual(scanLineForLinks('Run `cat docs/my notes.md`').map((link) => link.text), ['docs/my notes.md'])
  assert.deepEqual(scanLineForLinks('Run `cat ./my notes.md`').map((link) => link.text), ['./my notes.md'])
  assert.deepEqual(scanLineForLinks('Run `open file:///D:/repo/my file.md`').map((link) => link.text), ['D:/repo/my file.md'])
  assert.deepEqual(scanLineForLinks('See <docs/my notes.md>').map((link) => link.text), ['docs/my notes.md'])
  // Root-level filenames with no separator remain unmatched by plain-text scanner.
  assert.deepEqual(scanLineForLinks('`my notes.md`'), [])
})

test('scanLineForLinks detects unquoted paths with spaces without regressing prose or multi-path lines', () => {
  const where = (line: string): unknown => scanLineForLinks(line).map(({ text, line, column }) => ({ text, line, column }))

  // Windows absolute, explicit relative, POSIX absolute, and bare relative paths with spaces.
  assert.deepEqual(where(String.raw`Wrote C:\Users\me\My Documents\Q4 Report 2026.pdf to disk`), [
    { text: String.raw`C:\Users\me\My Documents\Q4 Report 2026.pdf`, line: undefined, column: undefined },
  ])
  assert.deepEqual(where(String.raw`See C:\repo\folder with spaces\file.txt:12:4 - error`), [
    { text: String.raw`C:\repo\folder with spaces\file.txt`, line: 12, column: 4 },
  ])
  assert.deepEqual(where('See ./my notes.md for details'), [
    { text: './my notes.md', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('See ./folder with spaces/my file.txt:9:2 for details'), [
    { text: './folder with spaces/my file.txt', line: 9, column: 2 },
  ])
  assert.deepEqual(where('See ../docs/my notes.md'), [
    { text: '../docs/my notes.md', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('error at /Users/me/My Project/my file.ts:12:4'), [
    { text: '/Users/me/My Project/my file.ts', line: 12, column: 4 },
  ])
  assert.deepEqual(where('Edited docs/my notes.md'), [
    { text: 'docs/my notes.md', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('docs/sub/my file.tsx(12,5): error TS1005'), [
    { text: 'docs/sub/my file.tsx', line: 12, column: 5 },
  ])
  assert.deepEqual(where('See docs/report (1).pdf, docs/other (2).pdf'), [
    { text: 'docs/report (1).pdf', line: undefined, column: undefined },
    { text: 'docs/other (2).pdf', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('See docs/v1.0 release notes.md'), [
    { text: 'docs/v1.0 release notes.md', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('See docs/archive 2026.7z'), [
    { text: 'docs/archive 2026.7z', line: undefined, column: undefined },
  ])
  assert.deepEqual(where('See docs/笔记 1.md and 笔记/my file.md and /home/me/笔记 1.md'), [
    { text: 'docs/笔记 1.md', line: undefined, column: undefined },
    { text: '笔记/my file.md', line: undefined, column: undefined },
    { text: '/home/me/笔记 1.md', line: undefined, column: undefined },
  ])

  // Clickable range checks for unquoted spaced paths with surrounding punctuation and locations.
  for (const [line, clickable] of [
    ['at docs/my notes.md:42.', 'docs/my notes.md:42'],
    ['(docs/my notes.md:42:7)', 'docs/my notes.md:42:7'],
    ['docs/my file.tsx(12,5): error', 'docs/my file.tsx(12,5)'],
    ['(docs/report (1).pdf)', 'docs/report (1).pdf'],
    ['docs/my notes.md:0', 'docs/my notes.md'],
  ] as const) {
    const [link] = scanLineForLinks(line)
    assert.ok(link, line)
    assert.equal(line.slice(link.start, link.end), clickable, line)
  }

  // Regression guards: extensionless explicit-root paths, prose slash-pairs, multi-path lines,
  // numeric versions, double-space columns, and unbalanced parentheticals must not merge.
  const texts = (line: string): string[] => scanLineForLinks(line).map((link) => link.text)
  assert.deepEqual(texts('see /usr/bin/git and notepad.exe'), ['/usr/bin/git'])
  assert.deepEqual(texts('see /usr/bin/git for details in README.md'), ['/usr/bin/git'])
  assert.deepEqual(texts('Run ./scripts/build to create bundle.js'), ['./scripts/build'])
  assert.deepEqual(texts(String.raw`Open C:\Users\dev\repo and edit package.json`), [String.raw`C:\Users\dev\repo`])
  assert.deepEqual(texts(String.raw`See C:\repo\a.ts and b.ts`), [String.raw`C:\repo\a.ts`])
  assert.deepEqual(texts('See ./script with file.txt'), ['./script'])
  assert.deepEqual(texts('See /usr/bin/python 3.12'), ['/usr/bin/python'])
  assert.deepEqual(texts(String.raw`See C:\repo\dir (see app.txt)`), [String.raw`C:\repo\dir`])
  assert.deepEqual(texts('docs/my  file.md'), [])
  assert.deepEqual(texts('C:\\repo\\my  file.md'), ['C:\\repo\\my'])
  assert.deepEqual(texts('score 3.5/4.0 in test.ts'), [])
  for (const prose of [
    'and/or use app.js',
    'read/write in config.json',
    'macOS/Linux via Node.js',
    'CI/CD for workflow.yml',
    'origin/main has app.js',
    'text/plain in README.md',
  ]) {
    assert.deepEqual(texts(prose), [], prose)
  }
  assert.deepEqual(texts('Use and/or src/app.ts'), ['src/app.ts'])
  assert.deepEqual(texts('compare origin/main src/app.ts'), ['src/app.ts'])
  assert.deepEqual(texts('git mv src/old src/new.ts'), ['src/new.ts'])
  assert.deepEqual(texts('diff --git a/src/old b/src/app.ts'), ['b/src/app.ts'])
  // Digit-leading extensions already terminate a path and must not merge with a following filename.
  assert.deepEqual(texts('See docs/archive.7z notes.md'), ['docs/archive.7z'])
  assert.deepEqual(texts('See ./archive.7z other.txt'), ['./archive.7z'])
  assert.deepEqual(texts(String.raw`See C:\repo\a.7z b.md`), [String.raw`C:\repo\a.7z`])
  // Tokens sliced mid-word by maxLength must never produce a truncated extension match.
  assert.deepEqual(texts(`docs/${'a'.repeat(145)} report.markdown`), [])
  // Explicit-root executables and mixed-separator commands must not swallow bare relative file arguments.
  assert.deepEqual(texts('/usr/bin/node dist/src/cli/cli.js'), ['/usr/bin/node', 'dist/src/cli/cli.js'])
  assert.deepEqual(texts('./node_modules/.bin/tsc src/main.ts'), ['./node_modules/.bin/tsc', 'src/main.ts'])
  assert.deepEqual(texts('/usr/bin/git diff src/main.ts'), ['/usr/bin/git', 'src/main.ts'])
  assert.deepEqual(texts(String.raw`C:\tools\python scripts/build.py`), [String.raw`C:\tools\python`, 'scripts/build.py'])
  assert.deepEqual(texts(String.raw`C:\tools\bin\my tool.exe`), [String.raw`C:\tools\bin\my tool.exe`])
})

test('buildLogicalLine and scanLineForLinks keep a spaced filename intact across a soft wrap', () => {
  const rowOne = asciiLine('Check out docs/my ', false)
  const rowTwo = asciiLine('notes.md:14:2 here', true)
  const getLine = (row: number): BufferLineLike | undefined => (row === 0 ? rowOne : row === 1 ? rowTwo : undefined)

  for (const clickedRow of [0, 1]) {
    const logical = buildLogicalLine(getLine, 18, clickedRow)
    assert.equal(logical.text, 'Check out docs/my notes.md:14:2 here')
    const [link] = scanLineForLinks(logical.text)
    assert.deepEqual(link, { type: 'path', text: 'docs/my notes.md', line: 14, column: 2, start: 10, end: 31 })
    assert.deepEqual(logical.cells[link!.start], { row: 0, column: 10, width: 1 })
    assert.deepEqual(logical.cells[link!.end - 1], { row: 1, column: 12, width: 1 })
  }
})

test('on a line wrapped over more rows than are read, the rows around the one asked about are the ones read', () => {
  const cols = 10
  const rows = 500
  // Row r holds its own number, so the text shows which rows were read. Every row but the first continues the line.
  const getLine = (row: number): BufferLineLike | undefined => row < 0 || row >= rows ? undefined : {
    isWrapped: row > 0,
    getCell: (column) => ({ getChars: () => String(row).padStart(cols, '0')[column]!, getWidth: () => 1 }),
  }
  const near = buildLogicalLine(getLine, cols, 3)
  assert.equal(near.cells[0]?.row, 0)
  assert.equal(near.cells.at(-1)?.row, LOGICAL_LINE_ROWS - 1)
  const far = buildLogicalLine(getLine, cols, 350)
  assert.equal(far.cells.length, LOGICAL_LINE_ROWS * cols)
  assert.equal(far.cells[0]?.row, 350 - LOGICAL_LINE_ROWS / 2)
  assert.ok(far.cells.some((cell) => cell.row === 350), 'the row asked about is read')
  assert.equal(far.cells.at(-1)?.row, 350 + LOGICAL_LINE_ROWS / 2 - 1)
})
