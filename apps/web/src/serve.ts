import { readdir } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLIENT_IP_HEADER } from './lib/auth-constants'
import { createTrustedClientIP } from './lib/client-ip.server'
import { compressedSuffix, selectCompression } from './lib/http-compression.server'
import type { WebRuntimeOptions } from './lib/runtime.server'

type BuiltEntry = {
  default: { fetch: (request: Request) => Promise<Response> }
  initializeWebRuntime: (options?: WebRuntimeOptions) => Promise<unknown>
  closeWebRuntime: () => Promise<void>
}

export async function startProductionServer({
  port = Number(process.env.PORT ?? 3000), hostname = '0.0.0.0', runtime,
}: { port?: number; hostname?: string; runtime?: WebRuntimeOptions } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port')
  const resolveClientIP = createTrustedClientIP(process.env.AUTH_TRUSTED_PROXY_CIDRS)

  const entry = await import(new URL('../dist/server/server.js', import.meta.url).href) as BuiltEntry
  const clientDirectory = fileURLToPath(new URL('../dist/client/', import.meta.url))
  const files = await readdir(clientDirectory, { recursive: true, withFileTypes: true })
  const assets = new Map(files.filter((file) => file.isFile()).map((file) => {
    const path = resolve(file.parentPath, file.name)
    const pathname = '/' + relative(clientDirectory, path).split(/[\\/]/).map(encodeURIComponent).join('/')
    return [pathname, path]
  }))

  await entry.initializeWebRuntime(runtime)
  try {
    const server = Bun.serve({
      port,
      hostname,
      fetch(request, server) {
        if (request.method === 'GET' || request.method === 'HEAD') {
          const pathname = new URL(request.url).pathname
          const path = assets.get(pathname)
          if (path && !/\.(?:br|gz)$/.test(pathname)) {
            const file = Bun.file(path)
            const codings = (['br', 'gzip'] as const).filter((coding) => assets.has(pathname + compressedSuffix[coding]))
            const coding = request.headers.has('range') ? undefined : selectCompression(request.headers.get('accept-encoding'), codings)
            const body = coding ? Bun.file(assets.get(pathname + compressedSuffix[coding])!) : file
            const headers = new Headers({
              'Content-Type': file.type || 'application/octet-stream',
              'Content-Length': String(body.size),
              'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
            })
            if (codings.length) headers.set('Vary', 'Accept-Encoding')
            if (coding) headers.set('Content-Encoding', coding)
            return new Response(request.method === 'GET' ? body : null, { headers })
          }
        }
        const headers = new Headers(request.headers)
        headers.delete(CLIENT_IP_HEADER)
        const address = resolveClientIP(server.requestIP(request)?.address, headers.get('x-forwarded-for'))
        if (address) headers.set(CLIENT_IP_HEADER, address)
        return entry.default.fetch(new Request(request, { headers }))
      },
    })
    let closing: Promise<void> | undefined
    return { url: server.url, close: () => closing ??= server.stop().finally(() => entry.closeWebRuntime()) }
  } catch (error) {
    await entry.closeWebRuntime()
    throw error
  }
}

if (import.meta.main) {
  try {
    const server = await startProductionServer()
    const stop = () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      void server.close().catch(() => { process.exitCode = 1 })
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  } catch {
    console.error(JSON.stringify({ event: 'web_bootstrap_failed' }))
    process.exitCode = 1
  }
}
