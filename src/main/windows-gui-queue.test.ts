import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { windowsGuiTicket } from './windows-gui-queue.js'

test('Windows shares FIFO across processes and reclaims crashed owners and canceled waiters', {
  skip: process.platform !== 'win32', timeout: 15_000,
}, async t => {
  const namespace = 'GuiTest.' + randomUUID()
  const source = `
    import { windowsGuiTicket } from ${JSON.stringify(new URL('./windows-gui-queue.js', import.meta.url).href)}
    const ticket = windowsGuiTicket(process.argv[1])
    process.on('message', action => {
      if (action === 'close') ticket.close()
      process.send(action === 'close' ? 'closed' : ticket.position())
    })
    process.send(ticket.position())
  `
  const anotherProcess = async (position: number) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, namespace], {
      cwd: tmpdir(), windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    t.after(() => { child.kill() })
    assert.equal((await once(child, 'message'))[0], position)
    return child
  }
  const owner = await anotherProcess(1)
  const middle = windowsGuiTicket(namespace)
  t.after(() => middle.close())
  assert.equal(middle.position(), 2)
  const next = await anotherProcess(3)
  middle.close()
  const tail = windowsGuiTicket(namespace)
  t.after(() => tail.close())
  assert.equal(tail.position(), 3)
  const died = once(owner, 'exit')
  owner.kill()
  await died
  next.send('position')
  assert.equal((await once(next, 'message'))[0], 1)
  assert.equal(tail.position(), 2)
  next.send('close')
  assert.equal((await once(next, 'message'))[0], 'closed')
  assert.equal(tail.position(), 1)
})
