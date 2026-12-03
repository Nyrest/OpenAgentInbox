import { createDbClient } from '@openagentinbox/db'
import { runWorker } from '../../../../worker/src/index'
import { startProductionServer } from '../../serve'
import { mailCert, mailHost, webhookHost } from './services'

const webhookPort = Number(process.argv[2])
if (!Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535) throw new Error('Invalid fixture webhook port')
const target = `http://${webhookHost}:${webhookPort}/events`
const receiver = `http://127.0.0.1:${webhookPort}/events`

async function eventResolver(hostname: string) {
  if (hostname !== webhookHost) throw new Error('Unexpected fixture hostname')
  return [{ address: '93.184.216.34', family: 4 }]
}

const shutdown = new AbortController()
const stop = (message: unknown) => {
  if (message === 'stop') shutdown.abort()
}
process.on('message', stop)
// PGlite has one backend session. Sharing a one-connection PostgreSQL pool keeps
// each Parse/Bind/Sync cycle on that session, including during worker polling.
const dbClient = createDbClient({ maxConnections: 1 })
try {
  const web = await startProductionServer({
    hostname: '127.0.0.1', port: Number(process.env.PORT), runtime: { eventResolver, dbClient },
  })
  try {
    const worker = runWorker({
      signal: shutdown.signal, dbClient,
      outboundMailConnection: {
        ca: mailCert,
        async resolveAddress(hostname) {
          if (hostname !== mailHost) throw new Error('Unexpected fixture SMTP hostname')
          return '127.0.0.1'
        },
      },
      webhooks: {
        resolveHostname: eventResolver,
        async request(url, { method, headers, body, signal, timeoutMs }) {
          if (String(url) !== target) throw new Error('Unexpected fixture webhook URL')
          const deadline = AbortSignal.timeout(timeoutMs ?? 15_000)
          return fetch(receiver, { method, headers, body, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, redirect: 'error' })
        },
      },
    })
    process.send?.('web.ready')
    await worker
  } finally {
    await web.close()
  }
} finally {
  process.off('message', stop)
  try {
    await dbClient.close()
  } finally {
    process.disconnect?.()
  }
}
