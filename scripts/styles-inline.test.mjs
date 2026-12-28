import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inlineStyles, KEPT_LINE, PART_LINE } from './styles-inline.mjs'

const folder = new URL('../src/renderer/', import.meta.url)
const read = async name => (await readFile(new URL(name, folder), 'utf8')).replace(/\r\n/g, '\n')

/**
 * Reads CSS text the way a browser divides it: comments, quoted text (with `\` escapes) and blocks.
 * `problem` says why the text is not a whole number of rules, or is null. `bare` is the text without comments and
 * with every quoted text emptied; `urls` are the addresses of its `url(…)` calls.
 */
function scan(text) {
  let depth = 0
  let bare = ''
  const urls = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2)
      if (end < 0) return { problem: 'ends inside a comment', bare, urls }
      index = end + 1
      bare += ' '
    } else if (char === '"' || char === "'") {
      let end = index + 1
      while (end < text.length && text[end] !== char && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1
      if (text[end] !== char) return { problem: 'has a quoted text that is not closed', bare, urls }
      if (/url\(\s*$/i.test(bare)) urls.push(text.slice(index + 1, end))
      index = end
      bare += char + char
    } else {
      if (char === '{') depth++
      else if (char === '}' && --depth < 0) return { problem: 'closes a block it did not open', bare, urls }
      bare += char
    }
  }
  for (const match of bare.matchAll(/url\(\s*([^\s'")][^)]*?)\s*\)/gi)) urls.push(match[1])
  if (depth > 0) return { problem: 'ends inside a block', bare, urls }
  if (!bare.trimEnd().endsWith('}')) return { problem: 'does not end with the } of a rule', bare, urls }
  return { problem: null, bare, urls }
}

/** Whether a `url(…)` address is found from the folder of the file it is written in. */
const relative = address => !/^(?:[a-z][a-z\d+.-]*:|#|\/)/i.test(address)

/**
 * The rules of the app are split over src/renderer/styles/*.css so that branches which style different components
 * edit different files. Their order is the order in which the rules apply, so it is written down once, in styles.css.
 */
test('styles.css lists every part of src/renderer/styles/ once, and holds nothing else', async () => {
  const lines = (await read('styles.css')).split('\n')
  assert.equal(lines.pop(), '', 'styles.css ends with a line break')
  const others = lines.filter(line => line !== KEPT_LINE && !PART_LINE.test(line))
  assert.deepEqual(others, [], "styles.css holds only lines like @import './styles/<name>.css'; put rules in the part of their component")
  const listed = lines.filter(line => PART_LINE.test(line)).map(line => PART_LINE.exec(line)[1].slice('styles/'.length))
  const files = (await readdir(new URL('styles/', folder))).sort()
  assert.ok(files.length > 10, 'src/renderer/styles/ holds the parts')
  assert.deepEqual(files.filter(name => !name.endsWith('.css')), [], 'src/renderer/styles/ holds only .css files')
  assert.deepEqual([...listed].sort(), files, 'each file of src/renderer/styles/ is listed in styles.css exactly once, and each listed file exists')
  const first = lines.findIndex(line => PART_LINE.test(line))
  assert.deepEqual(lines.slice(first).filter(line => !PART_LINE.test(line)), [], 'other imports come before the parts')
})

test('every part is a whole number of rules, and holds nothing that works only in the file it is written in', async () => {
  for (const name of await readdir(new URL('styles/', folder))) {
    const text = await read(`styles/${name}`)
    const { problem, bare, urls } = scan(text)
    assert.equal(problem, null, `src/renderer/styles/${name} ${problem}`)
    assert.ok(text.endsWith('\n'), `src/renderer/styles/${name} ends with a line break`)
    assert.doesNotMatch(bare, /@import\b/i, `src/renderer/styles/${name} imports nothing: an @import works only at the top of the one file the app loads`)
    assert.deepEqual(urls.filter(relative), [], `src/renderer/styles/${name} has no relative url(): the app loads the rules from src/renderer/styles.css, one folder up`)
  }
})

test('the app is given the parts as one file, in the listed order', async () => {
  const list = await readFile(new URL('styles.css', folder), 'utf8')
  let expected = ''
  for (const line of list.split(/(?<=\n)/)) {
    const part = /^@import '\.\/(styles\/[\w-]+\.css)';\r?\n$/.exec(line)?.[1]
    expected += part ? await readFile(new URL(part, folder), 'utf8') : line
  }
  for (const built of [await inlineStyles(), await inlineStyles(fileURLToPath(new URL('styles.css', folder)))]) {
    assert.equal(built, expected)
    assert.doesNotMatch(built, /@import '\.\/styles\//)
    assert.ok(built.length > list.length * 10, 'the parts were put in')
  }
})

test('a line of the list that is not a part stops the build', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'styles-inline-'))
  try {
    await mkdir(join(temp, 'styles'))
    await writeFile(join(temp, 'styles', 'a.css'), '.a { color: red; }\n')
    await writeFile(join(temp, 'styles', 'b.css'), '.b { color: blue; }\r\n')
    const built = async list => { await writeFile(join(temp, 'styles.css'), list); return inlineStyles(join(temp, 'styles.css')) }
    assert.equal(await built(`${KEPT_LINE}\n@import './styles/b.css';\n@import './styles/a.css';\n`), `${KEPT_LINE}\n.b { color: blue; }\r\n.a { color: red; }\n`)
    assert.equal(await built(`${KEPT_LINE}\r\n@import './styles/a.css';\r\n`), `${KEPT_LINE}\r\n.a { color: red; }\n`, 'each line keeps its own line ending')
    const refused = [
      '@import "./styles/a.css";',
      "@import './styles/a.css'",
      "@import './styles/a.css' screen;",
      "@import url('./styles/a.css');",
      " @import './styles/a.css';",
      "@import './styles/a.css'; ",
      "@import './other.css';",
      '.a { color: red; }',
      '/* a comment */',
      '',
    ]
    for (const line of refused) await assert.rejects(built(`${KEPT_LINE}\n${line}\n@import './styles/a.css';\n`), /styles\.css: ".*" is not a line like/, `"${line}" is refused`)
    await assert.rejects(built(`${KEPT_LINE}\n@import './styles/a.css';`), /must end with a line break/)
    await assert.rejects(built(''), /must end with a line break/)
    await assert.rejects(built("@import './styles/missing.css';\n"), /ENOENT/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('the checks of these tests find what they should', () => {
  const problem = text => scan(text).problem
  assert.equal(problem('a { b: c }\n@media (x) { d { e: f } }\n/* { */\n'), null)
  assert.equal(problem('a::after { content: "}" }\nb::after { content: \'\\\'{\' }\n'), null)
  assert.equal(problem('a { b: "c \\\nd" }\n'), null, 'a quoted text may go on after a \\ at the end of a line')
  assert.equal(problem('a { b: c }\nd {\n'), 'ends inside a block')
  assert.equal(problem('a { b: c } }\n'), 'closes a block it did not open')
  assert.equal(problem('a { b: c }\n/* open\n'), 'ends inside a comment')
  assert.equal(problem("a { b: 'c\n }\n"), 'has a quoted text that is not closed')
  assert.equal(problem('a { b: c }\n.d,\n'), 'does not end with the } of a rule')
  assert.equal(problem('a { b: c }\n.d\n/* a comment */\n'), 'does not end with the } of a rule')
  assert.equal(problem('/* only a comment */\n'), 'does not end with the } of a rule')
  assert.doesNotMatch(scan("/* @import './x.css'; */\na { content: '@import'; }\n").bare, /@import\b/i)
  assert.match(scan("@import './x.css';\na { b: c }\n").bare, /@import\b/i)
  assert.deepEqual(scan('a { b: url(./x.svg); c: url( "../y.png" ); d: url(\'data:image/png;base64,AA==\'); e: url(#f); }\n/* url(z.svg) */\ng { content: "url(h.svg)"; }\n').urls, ['../y.png', 'data:image/png;base64,AA==', './x.svg', '#f'])
  assert.deepEqual(['./x.svg', '../y.png', 'z.svg', 'data:image/png;base64,AA==', '#f', 'https://example.com/a.png', '/a.png'].filter(relative), ['./x.svg', '../y.png', 'z.svg'])
  assert.ok(PART_LINE.test("@import './styles/git-panel.css';"))
  for (const line of ['@import "./styles/a.css";', "@import './styles/a.css'", "@import './styles/sub/a.css';", "@import './a.css';", " @import './styles/a.css';"]) assert.ok(!PART_LINE.test(line), line)
})
