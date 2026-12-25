import { launchThread, type GitEvent, type Reply } from './background-exec.js'

// The utility process owns one launch thread. Its main loop only relays IPC
// and sets cancellation flags, so it never starts a second child concurrently.
const port = process.parentPort
const thread = launchThread()
thread.events.on('message', (message: Reply | GitEvent) => port.postMessage(message))
thread.events.once('error', () => process.exit(1))
thread.events.once('exit', code => process.exit(code))
port.on('message', event => thread.send(event.data))
