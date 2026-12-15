// The Node launcher and Electron main process share the check's entry module.
// Only Electron needs to exit before an unhandled pipe error opens a modal.
if (process.type === 'browser') {
  const { app } = await import('electron')
  let exiting = false

  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', error => {
      if (exiting) return
      if (error?.code === 'EPIPE') {
        exiting = true
        app.exit(1)
      } else if (stream.listenerCount('error') === 1) {
        // Preserve Node's unhandled error behavior when no other listener exists.
        throw error
      }
    })
  }
}
