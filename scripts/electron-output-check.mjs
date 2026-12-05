// Run with node scripts/electron-output-check.mjs on a desktop with Electron installed.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const ready = 'ready for pipe closure\n'

if (process.type === 'browser') {
  const { app } = await import('electron')
  const [, , mode, userData] = process.argv
  app.setPath('userData', userData)
  void app.whenReady().then(async () => {
    if (mode === 'healthy') {
      await Promise.all([write(process.stdout, 'healthy stdout\n'), write(process.stderr, 'healthy stderr\n')])
    } else if (mode === 'other-error') {
      const failure = Object.assign(new Error('unrelated stream failure'), { code: 'EIO' })
      assert.throws(() => process.stdout.emit('error', failure), error => error === failure)
    } else {
      const stream = mode === 'stdout' ? process.stdout : process.stderr
      const closed = join(userData, 'reader-closed')
      await write(stream, ready)
      while (!existsSync(closed)) await delay(20)

      if (mode !== 'capture-stderr') {
        stream.write('write after the reader closed\n')
        return
      }

      const output = execFileSync(process.execPath, ['-e', "console.error('child stderr'); console.log('child stdout')"], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', stdio: 'pipe',
      })
      assert.equal(output.trim(), 'child stdout')
      await write(process.stdout, 'synchronous child completed\n')
    }
    app.exit(0)
  }).catch(error => {
    console.error(error)
    app.exit(2)
  })
} else {
  const electron = (await import('electron')).default
  for (const [mode, closedStream, expectedCode] of [
    ['healthy', null, 0],
    ['stdout', 'stdout', 1],
    ['stderr', 'stderr', 1],
    ['capture-stderr', 'stderr', 0],
    ['other-error', null, 0],
  ]) {
    const userData = await mkdtemp(join(tmpdir(), 'electron-output-check-'))
    try {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(electron, [fileURLToPath(import.meta.url), mode, userData], {
        env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
      const output = { stdout: '', stderr: '' }
      let readerClosed = false
      for (const name of ['stdout', 'stderr']) {
        const stream = child[name]
        stream.setEncoding('utf8')
        stream.on('data', chunk => {
          output[name] += chunk
          if (name !== closedStream || readerClosed || !output[name].includes(ready)) return
          readerClosed = true
          stream.once('close', () => writeFileSync(join(userData, 'reader-closed'), ''))
          stream.destroy()
        })
      }

      const timer = setTimeout(() => child.kill(), 20_000)
      try {
        const [code, signal] = await once(child, 'close')
        assert.equal(signal, null, `${mode} timed out: ${JSON.stringify(output)}`)
        assert.equal(code, expectedCode, `${mode} exit: ${JSON.stringify(output)}`)
        assert.equal(readerClosed, Boolean(closedStream), `${mode} closed the expected reader`)
        if (mode === 'healthy') {
          assert.match(output.stdout, /healthy stdout/)
          assert.match(output.stderr, /healthy stderr/)
        }
        if (mode === 'capture-stderr') assert.match(output.stdout, /synchronous child completed/)
      } finally {
        clearTimeout(timer)
      }
    } finally {
      await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  console.log('Electron check output passed for healthy streams, broken stdout and stderr, and synchronous stderr capture.')
}

function write(stream, text) {
  return new Promise((resolve, reject) => stream.write(text, error => error ? reject(error) : resolve()))
}
