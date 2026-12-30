import type { IBuffer, IBufferCell, IBufferLine, ILinkProvider, Terminal } from '@xterm/xterm'
import { SerializeAddon } from '@xterm/addon-serialize'
import { parseTerminalPullUrl } from '../main/terminal-pr-preview-types.js'
import { buildLogicalLine, findLinksAtRow, isCutOffHyperlink, REJECTED_OSC8_URI, scanLineForLinks } from './terminal-links.js'

interface OscLinkCore {
  _oscLinkService?: { getLinkData(id: number): { uri: string } | undefined }
  _linkProviderService?: { linkProviders: ILinkProvider[] }
}

/** xterm's public cell API omits OSC 8 identity. Keep this version-specific access in one place. */
function oscId(cell: IBufferCell | undefined): number | null {
  const internal = cell as (IBufferCell & { hasExtendedAttrs?: () => boolean; extended?: { urlId?: number } }) | undefined
  const id = internal?.extended?.urlId
  if (typeof internal?.hasExtendedAttrs === 'function' && !internal.hasExtendedAttrs()) return 0
  return typeof id === 'number' ? id : null
}

/** SerializeAddon omits OSC 8 attributes. Its string serializer writes each cell's getChars() verbatim,
 * so a temporary buffer facade can supply the missing OSC delimiters only for linked cells.
 * The facade changes serializer-owned cell objects, never live buffer lines or terminal attributes. */
function serializeWithPullLinks(terminal: Terminal, linkUri: (id: number) => string | undefined): string {
  const wrapBuffer = (buffer: IBuffer): IBuffer => {
    const facade: IBuffer = Object.create(buffer)
    facade.getLine = row => {
      const line = buffer.getLine(row)
      if (!line) return undefined
      const wrapped: IBufferLine = Object.create(line)
      wrapped.getCell = (column, reuse) => {
        const cell = line.getCell(column, reuse)
        if (!cell) return undefined
        const id = oscId(cell)
        const original = Object.getPrototypeOf(cell).getChars as IBufferCell['getChars']
        cell.getChars = () => {
          const text = original.call(cell)
          if (!text || id === 0) return text
          const uri = (id === null ? null : parseTerminalPullUrl(linkUri(id)))?.url ?? REJECTED_OSC8_URI
          return `\u001b]8;id=desktop-restore;${uri}\u001b\\${text}\u001b]8;;\u001b\\`
        }
        return cell
      }
      return wrapped
    }
    return facade
  }
  const facade: Terminal = Object.create(terminal)
  const buffers = terminal.buffer
  Object.defineProperty(facade, 'buffer', { value: {
    normal: wrapBuffer(buffers.normal), alternate: wrapBuffer(buffers.alternate), active: buffers.active,
  } })
  const serializer = new SerializeAddon()
  serializer.activate(facade)
  return serializer.serialize({ scrollback: 0, excludeModes: true })
}

export function installTerminalPullLinks(terminal: Terminal): { visible: () => string[]; serializeSnapshot: () => string } | null {
  const core = (terminal as unknown as { _core?: OscLinkCore })._core
  const links = core?._oscLinkService
  const providers = core?._linkProviderService?.linkProviders
  const oscProvider = providers?.[0]
  if (!links || typeof links.getLinkData !== 'function' || !providers || providers.length !== 1 || !oscProvider
    || oscId(terminal.buffer.active.getLine(0)?.getCell(0)) === null) return null
  // The built-in OSC provider must not claim a rejected marker's range: ordinary text-link fallback stays available.
  // Nor the range of an address the CLI cut off where it broke the row: the text-link provider has the whole one.
  providers[0] = { provideLinks: (row, callback) => oscProvider.provideLinks(row, result => {
    const buffer = terminal.buffer.active
    const targetAt = (line: number, column: number) => links.getLinkData(oscId(buffer.getLine(line)?.getCell(column)) ?? 0)?.uri
    let found: ReturnType<typeof findLinksAtRow> | undefined
    const accepted = result?.filter(link => link.text !== REJECTED_OSC8_URI && !(/^https?:/i.test(link.text)
      && isCutOffHyperlink(found ??= findLinksAtRow(line => buffer.getLine(line), terminal.cols, row - 1), row - 1,
        { target: link.text, start: link.range.start.x - 1, end: link.range.end.x }, targetAt)))
    callback(accepted?.length ? accepted : undefined)
  }) }

  const visible = () => {
    const buffer = terminal.buffer.active
    const targets = new Set<string>()
    const add = (url: unknown) => {
      const target = parseTerminalPullUrl(url)
      if (target && targets.size < 100) targets.add(target.url)
    }
    const end = Math.min(buffer.length, buffer.viewportY + terminal.rows)
    let row = buffer.viewportY
    while (row < end) {
      const logical = buildLogicalLine(index => buffer.getLine(index), terminal.cols, row)
      const identities = new Map<number, number[]>()
      for (const ref of logical.cells) {
        if (identities.has(ref.row)) continue
        const line = buffer.getLine(ref.row)
        const ids: number[] = []
        for (let col = 0; col < terminal.cols; col++) {
          const id = oscId(line?.getCell(col))
          if (id === null) return []
          ids.push(id)
          if (id && ref.row >= buffer.viewportY && ref.row < end) add(links.getLinkData(id)?.uri)
        }
        identities.set(ref.row, ids)
      }
      for (const link of scanLineForLinks(logical.text)) {
        if (link.type !== 'url') continue
        // The ordinary link scanner trims sentence punctuation; an empty query delimiter is still noncanonical.
        if (logical.text[link.end] === '?') continue
        const firstRow = logical.cells[0]?.row ?? row
        const lastRow = logical.cells.at(-1)?.row ?? row
        if ((link.start === 0 && buffer.getLine(firstRow)?.isWrapped) ||
          (link.end === logical.text.length && buffer.getLine(lastRow + 1)?.isWrapped)) continue
        const cells = logical.cells.slice(link.start, link.end)
        if (!cells.some(cell => cell.row >= buffer.viewportY && cell.row < end)) continue
        if (cells.every(cell => identities.get(cell.row)?.[cell.column] === 0)) add(link.text)
      }
      const last = logical.cells.at(-1)?.row ?? row
      row = Math.max(row + 1, last + 1)
    }
    return [...targets]
  }
  return { visible, serializeSnapshot: () => serializeWithPullLinks(terminal, id => links.getLinkData(id)?.uri) }
}
