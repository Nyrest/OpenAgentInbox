import { expect, spyOn, test } from 'bun:test'
import { WebhookVerificationError } from '@openagentinbox/providers'
import { ForbiddenError, UnauthorizedError, type ActorContext } from '@openagentinbox/shared'
import { createWebhookHandler, downloadAttachment } from './mail-routes.server'

test('passes unmodified webhook bytes to verification and reports verification errors', async () => {
  const body = '{ "type": "email.delivered", "escaped": "\\r\\n" }'
  const handler = createWebhookHandler(async () => ({
    providerIngress: {
      async receive(providerId, request) {
        expect(providerId).toBe('connection')
        if (request.headers.get('svix-id') !== 'valid') throw new WebhookVerificationError()
        expect(await request.text()).toBe(body)
      },
    },
  }))
  const params = { providerId: 'connection' }
  const request = (id: string) => new Request('https://box.example.com/webhooks/providers/connection', {
    method: 'POST', body, headers: { 'svix-id': id },
  })
  expect((await handler({ params, request: request('valid') })).status).toBe(204)
  expect((await handler({ params, request: request('tampered') })).status).toBe(401)
})

test('webhook failures never log arbitrary path segments, exception messages or mutable error names', async () => {
  const error = new TypeError('sensitive@example.org')
  error.name = 'private'
  const handler = createWebhookHandler(async () => { throw error })
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const params = { providerId: 'sensitive@example.org' }
    const request = new Request('https://inbox.example.org/webhooks/providers/' + params.providerId, { method: 'POST' })
    expect((await handler({ params, request })).status).toBe(503)
    expect(warn.mock.calls.map(([entry]) => JSON.parse(String(entry)))).toEqual([{
      event: 'provider_webhook_rejected', providerId: null, status: 503, reason: 'processing_error', errorName: 'TypeError',
    }])
  } finally {
    warn.mockRestore()
  }
})

test('checks credential and tenant access before writing a safe streaming response', async () => {
  const actor: ActorContext = { credential: 'session', userId: 'owner', scopes: [] }
  let payload = 0
  const getServices = async () => ({
    auth: { options: { baseURL: 'https://box.example.com' } },
    authz: {
      async authenticate(headers: Headers) {
        if (headers.has('authorization')) {
          return { ...actor, credential: 'oauth' as const, audiences: ['https://box.example.com/mcp'] }
        }
        if (!headers.has('cookie')) throw new UnauthorizedError()
        return actor
      },
    },
    attachments: {
      async download(requester: ActorContext, { attachmentId }: { attachmentId: string }) {
        if (attachmentId !== 'permitted') throw new ForbiddenError()
        expect(requester).toEqual(actor)
        return {
          attachment: {
            id: attachmentId, filename: 'image\r\n.png', contentType: 'image/png', sizeBytes: 3, contentId: null,
            messageId: 'message', draftId: null, contentDisposition: 'attachment', extractionStatus: 'pending' as const,
            extractedText: null,
          },
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (payload === 3) controller.close()
              else controller.enqueue(Uint8Array.of(++payload))
            },
          }),
          inline: true,
        }
      },
    },
  })
  const request = (authenticated: boolean) => new Request('https://box.example.com/api/attachments/permitted?inline=1', {
    headers: authenticated ? { cookie: 'session=valid' } : {},
  })
  const access = (attachmentId: string, authenticated: boolean) =>
    downloadAttachment({ request: request(authenticated), params: { attachmentId } }, getServices)
  expect((await access('permitted', false)).status).toBe(401)
  expect((await downloadAttachment({
    request: new Request('https://box.example.com/api/attachments/permitted', { headers: { Authorization: 'Bearer mcp' } }),
    params: { attachmentId: 'permitted' },
  }, getServices)).status).toBe(401)
  expect((await access('foreign', true)).status).toBe(404)
  const response = await access('permitted', true)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('image/png')
  expect(response.headers.get('content-disposition')).toStartWith('inline; filename="image__.png"')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3])
})
