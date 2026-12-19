import { readdir } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { loadServerEnv, startupErrorMessage } from '@openagentinbox/shared'
import { CLIENT_IP_HEADER } from './lib/auth-constants'
import { createTrustedClientIP } from './lib/client-ip.server'
import { compressedSuffix, selectCompression } from './lib/http-compression.server'
import { startInfrastructure } from './lib/infrastructure.server'
import type { WebRuntimeOptions } from './lib/runtime.server'
import { runWorker } from './worker'

type BuiltEntry = {
  default: { fetch: (request: Request) => Promise<Response> }
  initializeWebRuntime: (options?: WebRuntimeOptions) => Promise<unknown>
  closeWebRuntime: () => Promise<void>
}

export async function startProductionServer({
  hostname = '0.0.0.0', runtime,
}: { hostname?: string; runtime: WebRuntimeOptions & Required<Pick<WebRuntimeOptions, 'env' | 'infrastructure'>> }) {
  const { env } = runtime
  const resolveClientIP = createTrustedClientIP()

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
      port: env.PORT,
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
    return {
      url: server.url,
      close(force = false) {
        const stopped = force || !closing ? server.stop(force) : closing
        return closing ??= stopped.finally(() => entry.closeWebRuntime())
      },
    }
  } catch (error) {
    await entry.closeWebRuntime()
    throw error
  }
}

async function run(mode: 'all' | 'web' | 'worker') {
  const shutdown = new AbortController()
  const cancelJobs = new AbortController()
  const stop = () => shutdown.abort()
  const stopped = new Promise<void>((resolve) => shutdown.signal.addEventListener('abort', () => resolve(), { once: true }))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const env = loadServerEnv()
    const infrastructure = await startInfrastructure(env)
    let web: Awaited<ReturnType<typeof startProductionServer>> | undefined
    let worker: Promise<void> | undefined
    try {
      if (!shutdown.signal.aborted && mode !== 'worker') {
        web = await startProductionServer({ runtime: { env, infrastructure } })
      }
      if (!shutdown.signal.aborted && mode !== 'web') {
        worker = runWorker({
          ...infrastructure, encryptionKey: env.BETTER_AUTH_SECRET, appUrl: env.BETTER_AUTH_URL,
          signal: shutdown.signal, jobSignal: cancelJobs.signal,
        })
      }
      await (worker ? Promise.race([worker, stopped]) : stopped)
    } finally {
      const http = web?.close()
      stop()
      const deadline = new AbortController()
      try {
        const drained = Promise.allSettled([http, worker])
        const results = await Promise.race([
          drained,
          wait(25_000, undefined, { signal: deadline.signal }).catch(() => undefined),
        ])
        if (!results) {
          cancelJobs.abort()
          void web?.close(true)
          console.warn(JSON.stringify({ event: 'shutdown_timeout', mode }))
        } else {
          const failure = results.find((result) => result.status === 'rejected')
          if (failure) throw failure.reason
        }
      } finally {
        deadline.abort()
        const closing = infrastructure.close()
        if (cancelJobs.signal.aborted) {
          // A PostgreSQL pool can wait indefinitely for an active query.
          await Promise.race([closing, wait(4_000, undefined, { ref: false })])
          process.exit(1)
        }
        await closing
      }
    }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) {
  const [mode = 'all', ...extra] = process.argv.slice(2)
  if (extra.length || (mode !== 'all' && mode !== 'web' && mode !== 'worker')) {
    console.error('Usage: main.ts [all|web|worker]')
    process.exit(1)
  }
  try {
    await run(mode)
  } catch (error) {
    console.error(JSON.stringify({ event: 'startup_failed', mode, error: startupErrorMessage(error) }))
    process.exit(1)
  }
}
