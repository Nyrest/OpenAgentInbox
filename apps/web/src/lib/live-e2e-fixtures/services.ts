import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type TLSSocket } from 'node:tls'

export const mailHost = 'mail.example.com'
export const mailCert = readFileSync(new URL('../../../../../packages/providers/test/fixtures/loopback-cert.pem', import.meta.url), 'utf8')
const mailKey = readFileSync(new URL('../../../../../packages/providers/test/fixtures/loopback-key.pem', import.meta.url), 'utf8')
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

export async function startSmtpFixture() {
  const messages: { envelope: string[]; raw: string }[] = []
  const sockets = new Set<TLSSocket>()
  const server = createServer({ cert: mailCert, key: mailKey }, (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.write('220 mail.example.com ESMTP live fixture\r\n')
    socket.setEncoding('latin1')
    let pending = ''
    let inData = false
    let data: string[] = []
    let envelope: string[] = []
    socket.on('data', (chunk: string) => {
      pending += chunk
      let end = pending.indexOf('\r\n')
      while (end >= 0) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        end = pending.indexOf('\r\n')
        if (inData) {
          if (line === '.') {
            messages.push({ envelope, raw: data.join('\r\n') + '\r\n' })
            inData = false
            data = []
            envelope = []
            socket.write('250 2.0.0 accepted\r\n')
          } else data.push(line.startsWith('..') ? line.slice(1) : line)
        } else if (/^EHLO /i.test(line)) {
          socket.write('250-mail.example.com\r\n250 SIZE 25000000\r\n')
        } else if (/^(MAIL FROM:|RCPT TO:)/i.test(line)) {
          envelope.push(line)
          socket.write('250 OK\r\n')
        } else if (/^DATA$/i.test(line)) {
          inData = true
          socket.write('354 End data with <CRLF>.<CRLF>\r\n')
        } else if (/^QUIT$/i.test(line)) socket.end('221 Bye\r\n')
        else socket.write('500 Unrecognized command\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('SMTP fixture has no TCP address')
  return {
    port: address.port, messages,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}
