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
