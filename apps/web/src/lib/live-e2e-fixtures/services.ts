export const webhookHost = 'webhook.example.com'
export const storageBucket = 'oai-live-mail'

export function startS3Fixture() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>()
  const objectHeaders = new Map<string, Headers>()
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname)
      const prefix = '/' + storageBucket
      if (!request.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) return new Response(null, { status: 403 })
      if (request.method === 'HEAD' && (path === prefix || path === prefix + '/')) return new Response()
      if (!path.startsWith(prefix + '/')) return new Response(null, { status: 404 })
      const key = path.slice(prefix.length + 1)
      switch (request.method) {
        case 'PUT': {
          const body = new Uint8Array(await request.arrayBuffer())
          objects.set(key, body)
          objectHeaders.set(key, new Headers({
            'content-type': request.headers.get('content-type') ?? 'application/octet-stream',
            'content-length': String(body.byteLength),
            'last-modified': new Date().toUTCString(),
            etag: '"live-test-etag"',
          }))
          return new Response(null, { headers: { etag: '"live-test-etag"' } })
        }
        case 'GET':
        case 'HEAD': {
          const bytes = objects.get(key)
          if (!bytes) return new Response(null, { status: 404 })
          return new Response(request.method === 'GET' ? bytes : null, { headers: objectHeaders.get(key) })
        }
        case 'DELETE':
          objects.delete(key)
          objectHeaders.delete(key)
          return new Response(null, { status: 204 })
        default:
          return new Response(null, { status: 405 })
      }
    },
  })
  return { server, objects }
}

export function startWebhookFixture() {
  const deliveries: { headers: Headers; body: string }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/events') return new Response(null, { status: 404 })
      deliveries.push({ headers: request.headers, body: await request.text() })
      return new Response(null, { status: 204 })
    },
  })
  const target = new URL('/events', server.url)
  target.hostname = webhookHost
  return { server, target: target.href, deliveries }
}

export function startMailFixture() {
  const messages: { from: string; to: string[]; subject: string; text: string }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/send') return new Response(null, { status: 404 })
      const message = await request.json() as (typeof messages)[number]
      messages.push(message)
      return Response.json({ success: true, result: { message_id: 'live-test-submission', queued: message.to } })
    },
  })
  return { server, messages }
}
