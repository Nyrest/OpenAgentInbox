import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

export { getWebRuntime as initializeWebRuntime, closeWebRuntime } from './lib/runtime.server'

export default createServerEntry({ fetch: handler.fetch })
