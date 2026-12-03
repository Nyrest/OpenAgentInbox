import { expect, test } from 'bun:test'
import { WebhookVerificationError } from '@openagentinbox/providers'
import { ForbiddenError, UnauthorizedError, type ActorContext } from '@openagentinbox/shared'
import { createWebhookHandler, downloadAttachment } from './mail-routes.server'

test('passes unmodified webhook bytes to verification and reports verification errors', async () => {
  const body = '{ "type": "email.delivered", "escaped": "\\r\\n" }'
  const handler = createWebhookHandler('resend-events', async () => ({
    providerIngress: {
      async receive(connectionId, route, request) {
        expect(connectionId).toBe('connection')
        expect(route).toBe('resend-events')
        if (request.headers.get('svix-id') !== 'valid') throw new WebhookVerificationError()
        expect(await request.text()).toBe(body)
      },
    },
  }))
  const params = { connectionId: 'connection' }
  const request = (id: string) => new Request('https://box.example.com/webhooks/events/resend/connection', {
    method: 'POST', body, headers: { 'svix-id': id },
  })
  expect((await handler({ params, request: request('valid') })).status).toBe(204)
  expect((await handler({ params, request: request('tampered') })).status).toBe(401)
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
