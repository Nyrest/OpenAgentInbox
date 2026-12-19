import { createDbClient } from '@openagentinbox/db'
import { loadServerEnv } from '@openagentinbox/shared'
import { startInfrastructure } from '../infrastructure.server'
import { startProductionServer } from '../../main'
import { runWorker } from '../../worker'
import { webhookHost } from './services'

const webhookPort = Number(process.argv[2])
if (!Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535) throw new Error('Invalid fixture webhook port')
const target = `http://${webhookHost}:${webhookPort}/events`
const mailPort = Number(process.argv[3])
if (!Number.isInteger(mailPort) || mailPort < 1 || mailPort > 65535) throw new Error('Invalid fixture mail port')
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
// each Parse/Bind/Sync cycle on that session, including while the worker claims jobs.
const env = loadServerEnv()
const infrastructure = await startInfrastructure(env, createDbClient({ databaseUrl: env.DATABASE_URL, maxConnections: 1 }))
try {
  let workerScript: string | undefined
  const web = await startProductionServer({
    hostname: '127.0.0.1',
    runtime: {
      env, eventResolver, infrastructure,
      async cloudflareFetch(url, init) {
        const script = String(url)
        const path = new URL(url).pathname.replace('/client/v4', '')
        if (!init?.method || init.method === 'GET') {
          const account = { id: 'live-account', name: 'Live Cloudflare' }
          const result = path === '/user/tokens/verify' ? { status: 'active' }
            : path === '/zones' ? [{ id: 'live-zone', name: 'example.com', account, status: 'active' }]
            : path === '/accounts' ? [account] : []
          return Response.json({ success: true, result })
        }
        if (init?.method !== 'PUT' || !script.startsWith('https://api.cloudflare.com/client/v4/accounts/live-account/workers/scripts/')) {
          throw new Error('Unexpected Cloudflare setup request')
        }
        if (!workerScript) {
          workerScript = script
          return Response.json({ success: false }, { status: 503 })
        }
        if (script !== workerScript) throw new Error('Repair must update the same Worker')
        const metadata = (init.body as FormData).get('metadata') as Blob
        const { bindings } = JSON.parse(await metadata.text())
        process.send?.({ workerSecret: bindings.find((item: { name: string }) => item.name === 'OAI_WEBHOOK_SECRET').text })
        return Response.json({ success: true })
      },
    },
  })
  try {
    const worker = runWorker({
      ...infrastructure, encryptionKey: env.BETTER_AUTH_SECRET, appUrl: env.BETTER_AUTH_URL, signal: shutdown.signal,
      async outboundFetch(url, init) {
        if (String(url) !== 'https://api.cloudflare.com/client/v4/accounts/live-account/email/sending/send') {
          throw new Error('Unexpected fixture mail endpoint')
        }
        return fetch(`http://127.0.0.1:${mailPort}/send`, { ...init, redirect: 'error' })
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
    await infrastructure.close()
  } finally {
    process.disconnect?.()
  }
}
