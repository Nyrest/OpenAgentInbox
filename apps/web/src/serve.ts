import { readdir } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_IP_HEADER } from './lib/auth-constants'

type BuiltEntry = {
  default: { fetch: (request: Request) => Promise<Response> }
  initializeWebRuntime: () => Promise<unknown>
  closeWebRuntime: () => Promise<void>
}

const entry = await import(new URL('../dist/server/server.js', import.meta.url).href) as BuiltEntry
const clientDirectory = fileURLToPath(new URL('../dist/client/', import.meta.url))
const files = await readdir(clientDirectory, { recursive: true, withFileTypes: true })
const assets = new Map(files.filter((file) => file.isFile()).map((file) => {
  const path = resolve(file.parentPath, file.name)
  const pathname = '/' + relative(clientDirectory, path).split(/[\\/]/).map(encodeURIComponent).join('/')
  return [pathname, path]
}))

const port = Number(process.env.PORT ?? 3000)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port')

try {
  await entry.initializeWebRuntime()
} catch {
  console.error(JSON.stringify({ event: 'web_bootstrap_failed' }))
  process.exit(1)
}
const server = Bun.serve({
  port,
  hostname: '0.0.0.0',
  fetch(request, server) {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const pathname = new URL(request.url).pathname
      const path = assets.get(pathname)
      if (path) {
        const file = Bun.file(path)
        return new Response(request.method === 'GET' ? file : null, {
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'Content-Length': String(file.size),
            'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
          },
        })
      }
    }
    const headers = new Headers(request.headers)
    headers.delete(CLIENT_IP_HEADER)
    const address = server.requestIP(request)?.address
    if (address) headers.set(CLIENT_IP_HEADER, address)
    return entry.default.fetch(new Request(request, { headers }))
  },
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.stop().then(() => entry.closeWebRuntime()).catch(() => {
      process.exitCode = 1
    })
  })
}
