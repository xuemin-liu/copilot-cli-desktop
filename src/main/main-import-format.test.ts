import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

// Node 24 runs these checks straight from source before typecheck. CI also runs the compiled test.
const folder = new URL(import.meta.url.endsWith('.ts') ? './' : '../../../src/main/', import.meta.url)

/**
 * An import that names several things on one line. Indented imports count: the lifecycle harness appends source with
 * its own imports to main.js. A template value before the brace, as in `from ${join(a, 'b')}`, is not such a list.
 */
const PACKED_IMPORT = /^\s*import\b[^'"${]*\{[^}]*,[^}]*\}/

/**
 * main.ts, the main-*.ts files split out of it and the main lifecycle test files are edited by many branches at once.
 * When an import lists several names on one line, two branches that each add a different name change the same line and
 * the merge conflicts. One name per line lets Git merge them.
 */
test('main.ts, main-*.ts and the main lifecycle tests list imported names one per line', async () => {
  const files = (await readdir(folder)).filter(name => /^main(-[a-z-]+)?\.ts$/.test(name) || /^main-lifecycle.*\.suite\.ts$/.test(name))
  for (const expected of ['main.ts', 'main-lifecycle.suite.ts', 'main-lifecycle.harness.suite.ts', 'main-lifecycle.helpers.suite.ts']) assert.ok(files.includes(expected), expected)
  const packed: string[] = []
  for (const file of files) {
    const lines = (await readFile(new URL(file, folder), 'utf8')).split(/\r?\n/)
    lines.forEach((line, index) => {
      if (PACKED_IMPORT.test(line)) packed.push(`src/main/${file}:${index + 1}`)
    })
  }
  assert.deepEqual(packed, [], 'Put each imported name on its own line, sorted, each followed by a comma, as the imports around it are.')
})

/**
 * The parts of the bridge (src/bridge/) and the preload scripts that put them together (src/preload/) are edited by
 * every branch that adds a call between a page and the main process, so they follow the same rule.
 */
test('src/bridge/ and src/preload/ list imported names one per line', async () => {
  const packed: string[] = []
  for (const name of ['bridge', 'preload']) {
    const files = (await readdir(new URL(`../${name}/`, folder))).filter(file => file.endsWith('.ts'))
    assert.ok(files.length > 0, `src/${name}/ holds TypeScript files`)
    for (const file of files) {
      const lines = (await readFile(new URL(`../${name}/${file}`, folder), 'utf8')).split(/\r?\n/)
      lines.forEach((line, index) => {
        if (PACKED_IMPORT.test(line)) packed.push(`src/${name}/${file}:${index + 1}`)
      })
    }
  }
  assert.deepEqual(packed, [], 'Put each imported name on its own line, sorted, each followed by a comma, as the imports around it are.')
})

test('the one-name-per-line check finds indented imports and passes template values', () => {
  for (const line of [
    "import { a, b } from './x.js'",
    "import type { A, B } from './x.js'",
    "import d, { a, b } from './x.js'",
    "        import { a, b as c } from './x.js';",
  ]) assert.ok(PACKED_IMPORT.test(line), line)
  for (const line of [
    "import { a } from './x.js'",
    "import './x.js'",
    '  a,',
    "        import * as real from ${JSON.stringify(join(dirname(mainPath), 'antigravity-mcp.js'))};",
  ]) assert.ok(!PACKED_IMPORT.test(line), line)
})

/**
 * Only the shard files end in .test.ts, and they import main-lifecycle.suite.ts. An area file that the list leaves out
 * would never run, and nothing else would say so. Any name counts, also one with a digit: a file that the pattern
 * skipped would be left out without a word.
 */
test('main-lifecycle.suite.ts lists every main lifecycle area file once', async () => {
  const areas = (await readdir(folder)).filter(name => /^main-lifecycle-.+\.suite\.ts$/.test(name)).sort()
  const lines = (await readFile(new URL('main-lifecycle.suite.ts', folder), 'utf8')).split(/\r?\n/).filter(line => line.trim() && !line.startsWith('//'))
  const listed = lines.map(line => /^import '\.\/(main-lifecycle-.+\.suite)\.js'$/.exec(line)?.[1] ?? line)
  assert.ok(areas.length > 0)
  assert.deepEqual(listed.map(name => `${name}.ts`).sort(), areas, 'main-lifecycle.suite.ts holds one import per main-lifecycle-*.suite.ts file and nothing else.')
})

/**
 * A static import or `export … from` that loads its module when the code runs: every one that is not written
 * `import type` or `export type`. The first group is the module name.
 */
const RUNTIME_IMPORT = /^[ \t]*(?:import|export)\s+(?!type[\s{])(?:[\w\s{},*$]*?\bfrom\s*)?['"]([^'"\n]+)['"]/gm

/**
 * main-variables.ts holds the variables the main process shares. It has to be able to load before main.ts and before
 * every main-*.ts file. An import from one of them, also through another module, would put it back in a cycle with the
 * file that starts the app, and the compiler accepts cycles. electron is on the list so that the file stays loadable
 * without the app.
 *
 * This reads source text. An import that is used only for its types still counts unless it is written `import type`:
 * write it that way instead of loosening this test.
 */
test('main-variables.ts reaches neither main.ts, another main-*.ts file nor electron', async () => {
  const start = new URL('main-variables.ts', folder)
  const importer = new Map<string, string | null>([[start.href, null]])
  const path = (href: string | null): string => href === null ? '' : `${path(importer.get(href) ?? null)}${importer.get(href) ? ' -> ' : ''}${href.slice(href.lastIndexOf('/') + 1)}`
  const reached: string[] = []
  const queue = [start]
  for (let file = queue.shift(); file; file = queue.shift()) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(RUNTIME_IMPORT)) {
      const name = match[1]!
      if (name === 'electron' || name.startsWith('electron/')) reached.push(`${path(file.href)} -> ${name}`)
      if (!name.startsWith('.') || !name.endsWith('.js')) continue
      let target = new URL(name.replace(/\.js$/, '.ts'), file)
      if (!await readFile(target).then(() => true, () => false)) target = new URL(`${target.href}x`)
      if (importer.has(target.href)) continue
      importer.set(target.href, file.href)
      const local = target.href.startsWith(folder.href) ? target.href.slice(folder.href.length) : ''
      if (/^main(-[^/]+)?\.ts$/.test(local)) reached.push(path(target.href))
      else queue.push(target)
    }
  }
  assert.ok(importer.size > 5, 'main-variables.ts imports its starting values, so the walk must find modules')
  assert.deepEqual(reached, [], 'main-variables.ts must not load these. Import only types from them (`import type`), or move what is needed to a module that does not load main.ts.')
})

test('the runtime import pattern skips type-only imports and finds the rest', () => {
  const names = (source: string): string[] => [...source.matchAll(RUNTIME_IMPORT)].map(match => match[1]!)
  assert.deepEqual(names([
    "import { a } from './a.js'",
    "import type { B } from './b.js'",
    'import {',
    '  c,',
    "} from './c.js'",
    'import type {',
    '  D,',
    "} from './d.js'",
    "import e, { type E } from './e.js'",
    "import * as f from './f.js'",
    "import './g.js'",
    "export { h } from './h.js'",
    "export * from './i.js'",
    "export type { J } from './j.js'",
    "export const k = 'from'",
    "const l = await import('./l.js')",
    "import { app } from 'electron'",
  ].join('\n')), ['./a.js', './c.js', './e.js', './f.js', './g.js', './h.js', './i.js', 'electron'])
})
