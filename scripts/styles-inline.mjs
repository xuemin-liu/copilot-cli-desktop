import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIST = fileURLToPath(new URL('../src/renderer/styles.css', import.meta.url))

/** The one line of styles.css that stays an import in the app: the toolbar's rules, which another page also loads alone. */
export const KEPT_LINE = "@import './browser-toolbar.css';"

/** A line of styles.css that names one of its parts: `@import './styles/<name>.css';`. */
export const PART_LINE = /^@import '\.\/(styles\/[\w-]+\.css)';$/

/**
 * src/renderer/styles.css is the list of its parts, src/renderer/styles/*.css, in the order the rules apply.
 * The app is given one file: each line that names a part is replaced by the text of that part.
 *
 * A line that is neither a part nor the kept import stops the build. Written into the app's file it would be an
 * @import after rules, which a browser ignores, so the rules of that part would be missing without any error.
 */
export async function inlineStyles(file = LIST) {
  const list = await readFile(file, 'utf8')
  let built = ''
  for (const line of list.split(/(?<=\n)/)) {
    const text = line.replace(/\r?\n$/, '')
    if (text === line) throw new Error(`${file}: the last line must end with a line break`)
    const part = PART_LINE.exec(text)?.[1]
    if (part) built += await readFile(join(dirname(file), part), 'utf8')
    else if (text === KEPT_LINE) built += line
    else throw new Error(`${file}: "${text}" is not a line like @import './styles/<name>.css'; put rules in a file of src/renderer/styles/`)
  }
  return built
}
