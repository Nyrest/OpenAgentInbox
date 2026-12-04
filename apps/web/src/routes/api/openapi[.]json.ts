import { getOpenApiDocument } from '@openagentinbox/api-mcp'
import { createFileRoute } from '@tanstack/react-router'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { selectCompression } from '../../lib/http-compression.server'

let document: Uint8Array<ArrayBuffer> | undefined
const compressed = new Map<string, Uint8Array<ArrayBuffer>>()

function openApi(request: Request) {
  const bytes = document ??= new TextEncoder().encode(JSON.stringify(getOpenApiDocument()))
  const coding = selectCompression(request.headers.get('accept-encoding'))
  let body = bytes
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', Vary: 'Accept-Encoding' })
  if (coding) {
    body = compressed.get(coding) ?? new Uint8Array(coding === 'br'
      ? brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
      : gzipSync(bytes))
    compressed.set(coding, body)
    headers.set('Content-Encoding', coding)
  }
  headers.set('Content-Length', String(body.byteLength))
  return new Response(body, { headers })
}

export const Route = createFileRoute('/api/openapi.json')({
  server: { handlers: { GET: ({ request }) => openApi(request) } },
})
