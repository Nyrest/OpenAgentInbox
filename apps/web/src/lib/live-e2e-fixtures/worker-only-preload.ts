Bun.plugin({
  name: 'worker-only-import-check',
  setup(build) {
    build.onLoad({ filter: /better-auth|[\\/]lib[\\/]auth\.ts$|dist[\\/]server[\\/]/ }, ({ path }) => {
      throw new Error(`Worker-only mode tried to import ${path}`)
    })
  },
})

// Bun IPC also works on platforms that cannot send a real SIGTERM.
process.on('message', (message) => {
  if (message === 'stop') {
    process.emit('SIGTERM')
    process.disconnect?.()
  }
})
