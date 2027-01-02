import { execFile, type ExecException } from 'node:child_process'
import { readdir, readFile, readlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'

const run = promisify(execFile)

function loadTcpTable() {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
  return koffi.load('iphlpapi.dll').func('uint32_t __stdcall GetExtendedTcpTable(void *table, void *size, int order, uint32_t family, int tableClass, uint32_t reserved)')
}
let tcpTable: ReturnType<typeof loadTcpTable> | undefined

/** Read in this process: starting netstat can take seconds on a busy or heavily scanned computer. */
function windowsLoopbackOwner(clientPort: number, serverPort: number): number | null {
  const query = tcpTable ??= loadTcpTable()
  const size = Buffer.alloc(4)
  let table = Buffer.alloc(64 * 1024)
  for (let attempt = 0; attempt < 5; attempt++) {
    size.writeUInt32LE(table.length)
    const status = query(table, size, 0, 2 /* AF_INET */, 4 /* TCP_TABLE_OWNER_PID_CONNECTIONS */, 0)
    if (status === 122 /* ERROR_INSUFFICIENT_BUFFER */) { table = Buffer.alloc(size.readUInt32LE() + 16 * 1024); continue }
    if (status !== 0) return null
    // MIB_TCPROW_OWNER_PID: state, local address, local port, remote address, remote port, owner. Addresses and ports are big-endian.
    const rows = table.readUInt32LE(0)
    for (let row = 4; row < 4 + rows * 24; row += 24) {
      if (table.readUInt32BE(row + 4) === 0x7f000001 && table.readUInt16BE(row + 8) === clientPort
        && table.readUInt32BE(row + 12) === 0x7f000001 && table.readUInt16BE(row + 16) === serverPort) return table.readUInt32LE(row + 20)
    }
    return null
  }
  return null
}

/** Identify the client end of an established IPv4 loopback connection among the supplied processes. */
export async function loopbackPeerPid(clientPort: number, serverPort: number, pids: readonly number[]): Promise<number | null> {
  if (pids.length === 0) return null
  const client = `127.0.0.1:${clientPort}`
  const server = `127.0.0.1:${serverPort}`
  try {
    if (process.platform === 'win32') {
      const pid = windowsLoopbackOwner(clientPort, serverPort)
      if (pid !== null && pids.includes(pid)) return pid
    } else if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', pids.join(','), `-iTCP@${server}`, '-sTCP:ESTABLISHED', '-Fpn'], { timeout: 2_000 })
        .catch((error: ExecException) => {
          // lsof exits 1 if any requested PID is gone. Its other rows still
          // identify live sockets. Require the same exact PID and endpoints below.
          if (error.code === 1 && typeof error.stdout === 'string') return { stdout: error.stdout }
          throw error
        })
      let pid = 0
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        if (line === `n${client}->${server}` && pids.includes(pid)) return pid
      }
    } else if (process.platform === 'linux') {
      const address = (port: number): string => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`
      const connections = await readFile('/proc/net/tcp', 'utf8')
      const clientAddress = address(clientPort)
      const serverAddress = address(serverPort)
      for (const line of connections.split('\n')) {
        const [, local, remote, state, , , , , , inode] = line.trim().split(/\s+/)
        if (local === clientAddress && remote === serverAddress && state === '01' && inode && inode !== '0') {
          const socket = `socket:[${inode}]`
          const owners = await Promise.all(pids.map(async (pid) => {
            const folder = `/proc/${pid}/fd`
            const names = await readdir(folder).catch(() => [])
            for (const name of names) {
              if (await readlink(`${folder}/${name}`).catch(() => null) === socket) return pid
            }
            return null
          }))
          const matches = owners.filter((pid) => pid !== null)
          return matches.length === 1 ? matches[0]! : null
        }
      }
    }
  } catch { /* Process and socket information may be unavailable on this machine. */ }
  return null
}
