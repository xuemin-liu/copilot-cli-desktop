import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import test from 'node:test'
import { loopbackPeerPid } from './loopback-peer.js'

test('the client end of a loopback connection is told apart from the server end', {
  skip: !['win32', 'darwin', 'linux'].includes(process.platform), timeout: 60000,
}, async t => {
  const server = createServer().listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const connected = once(server, 'connection')
  const client = spawn(process.execPath, ['-e', `require('node:net').connect(${port}, '127.0.0.1')`], { windowsHide: true, stdio: 'ignore' })
  t.after(() => client.kill())
  const [socket] = await connected as [Socket]
  t.after(() => socket.destroy())
  socket.on('error', () => {}) // Killing the client resets the connection.
  assert.ok(client.pid && socket.remotePort)
  assert.equal(await loopbackPeerPid(socket.remotePort, port, [process.pid, client.pid]), client.pid)
  assert.equal(await loopbackPeerPid(port, socket.remotePort, [process.pid, client.pid]), process.pid)
  assert.equal(await loopbackPeerPid(socket.remotePort, port, [process.pid]), null)
  // A short-lived child can exit between the process snapshot and the socket lookup.
  const exited = spawn(process.execPath, ['-e', ''], { windowsHide: true, stdio: 'ignore' })
  const [code] = await once(exited, 'exit')
  assert.equal(code, 0)
  assert.ok(exited.pid)
  assert.equal(await loopbackPeerPid(socket.remotePort, port, [exited.pid, client.pid, process.pid]), client.pid)
  assert.equal(await loopbackPeerPid(socket.remotePort, port, [exited.pid, process.pid]), null)
})
