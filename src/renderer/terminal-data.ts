import type { Terminal } from '@xterm/xterm'

/** xterm answers CSI 6 n synchronously in its default handler. The bytes alone could also mean a modified F3 key. */
export function onTerminalData(terminal: Pick<Terminal, 'onData'> & { parser: Pick<Terminal['parser'], 'registerCsiHandler'> },
  send: (data: string, cursorReport: boolean) => void) {
  let cursorQuery = false
  const query = terminal.parser.registerCsiHandler({ final: 'n' }, params => {
    cursorQuery = params[0] === 6
    return false
  })
  const input = terminal.onData(data => {
    const report = cursorQuery
    cursorQuery = false
    send(data, report)
  })
  return { dispose() { query.dispose(); input.dispose() } }
}
