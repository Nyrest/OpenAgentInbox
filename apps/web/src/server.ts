import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

export { getWebRuntime as initializeWebRuntime, closeWebRuntime } from './lib/runtime.server'
export * as providerFunctions from './server/providers.functions'
export * as domainFunctions from './server/domains.functions'
export * as inboxFunctions from './server/inboxes.functions'
export * as messageFunctions from './server/messages.functions'
export * as draftFunctions from './server/drafts.functions'
export * as metricsFunctions from './server/metrics.functions'

export default createServerEntry({ fetch: handler.fetch })
