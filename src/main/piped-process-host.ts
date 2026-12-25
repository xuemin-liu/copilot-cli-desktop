import { startPipedProcessHere, type PipedEvent, type PipedProcess, type PipedRequest } from './piped-process.js'
import { configureWindowsProcessWatchdogReporter } from './windows-process-watchdog.js'

// Runs one program for Desktop. It holds the program's job, so Windows ends the program when this process ends.
// Desktop ends this process once it has the last message: exiting right after sending one could lose it.
const port = process.parentPort
const post = (message: PipedEvent): void => port.postMessage(message)
configureWindowsProcessWatchdogReporter(message => post({ event: 'watchdog', message }))

let program: PipedProcess | undefined

const failed = ({ message, code }: NodeJS.ErrnoException): void => post({ event: 'failed', error: { message, code } })

port.on('message', ({ data: request }: { data: PipedRequest }) => {
  if ('input' in request) program?.write(request.input)
  else if ('finish' in request) void program?.finish(request.finish).then(() => post({ event: 'stopped' }))
  else if ('stop' in request) void program?.stop().then(() => post({ event: 'stopped' }))
  else {
    try { program = startPipedProcessHere(request.start) } catch (error) { return failed(error as Error) }
    program.started.then(() => post({ event: 'started' }), failed)
    // A copy, because a chunk can be a small view of a large shared buffer, and all of that would be sent.
    program.stdout.on('data', (chunk: Buffer) => post({ event: 'output', chunk: new Uint8Array(chunk) }))
    program.stdout.once('end', () => post({ event: 'closed' }))
    void program.exited.then(() => post({ event: 'exited' }))
  }
})
