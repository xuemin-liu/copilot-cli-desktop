import type { IBufferCell, ILinkProvider, Terminal } from '@xterm/xterm'
import { parseTerminalPullUrl } from '../main/terminal-pr-preview-types.js'
import { buildLogicalLine, REJECTED_OSC8_URI, scanLineForLinks } from './terminal-links.js'

interface OscLinkCore {
  _oscLinkService?: { getLinkData(id: number): { uri: string } | undefined }
  _linkProviderService?: { linkProviders: ILinkProvider[] }
}

/** xterm's public cell API omits OSC 8 identity. Keep this version-specific access in one place. */
function oscId(cell: IBufferCell | undefined): number | null {
  const id = (cell as (IBufferCell & { extended?: { urlId?: number } }) | undefined)?.extended?.urlId
  return typeof id === 'number' ? id : null
}

export function installTerminalPullLinks(terminal: Terminal): (() => string[]) | null {
  const core = (terminal as unknown as { _core?: OscLinkCore })._core
  const links = core?._oscLinkService
  const providers = core?._linkProviderService?.linkProviders
  const oscProvider = providers?.[0]
  if (!links || typeof links.getLinkData !== 'function' || !providers || providers.length !== 1 || !oscProvider
    || oscId(terminal.buffer.active.getLine(0)?.getCell(0)) === null) return null
  // The built-in OSC provider must not claim a rejected marker's range: ordinary text-link fallback stays available.
  providers[0] = { provideLinks: (row, callback) => oscProvider.provideLinks(row, result => {
    const accepted = result?.filter(link => link.text !== REJECTED_OSC8_URI)
    callback(accepted?.length ? accepted : undefined)
  }) }

  return () => {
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
}
