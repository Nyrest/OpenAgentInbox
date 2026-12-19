import { draftAttachmentSchema, webhookRejectionReason, type AttachmentService, type AuthzService, type ProviderIngressService } from '@openagentinbox/core'
import { WebhookVerificationError } from '@openagentinbox/providers'
import { AppError, NotFoundError, RateLimitedError, UnauthorizedError, ValidationError, type ActorContext } from '@openagentinbox/shared'
import { z } from 'zod'
import { getWebRuntime } from './runtime.server'

function endpointError(error: unknown, event: string | null, fallbackStatus = 500): Response {
  if (error instanceof AppError) {
    const safe = error.status === 403 ? new NotFoundError() : error
    const headers = new Headers({ 'Cache-Control': 'no-store' })
    if (safe instanceof RateLimitedError) headers.set('Retry-After', String(safe.retryAfter))
    return Response.json(safe.toEnvelope(), { status: safe.status, headers })
  }
  if (event) console.error(JSON.stringify({ event }))
  return Response.json({ error: { code: 'internal_error', message: 'Request failed' } }, {
    status: fallbackStatus, headers: { 'Cache-Control': 'no-store' },
  })
}

const providerIdSchema = z.uuid()

export function createWebhookHandler(
  getServices: () => Promise<{ providerIngress: Pick<ProviderIngressService, 'receive'> }> = getWebRuntime,
) {
  return async ({ request, params }: { request: Request; params: { providerId: string } }) => {
    try {
      if (params.providerId.length > 128) throw new NotFoundError()
      const { providerIngress } = await getServices()
      await providerIngress.receive(params.providerId, request)
      return new Response(null, { status: 204 })
    } catch (error) {
      const response = error instanceof WebhookVerificationError
        ? new Response(null, { status: 401 })
        : endpointError(error, null, 503)
      const reason = webhookRejectionReason(error)
      // The path segment is untrusted. Only log IDs in the format generated for provider connections.
      console.warn(JSON.stringify({
        event: 'provider_webhook_rejected', providerId: providerIdSchema.safeParse(params.providerId).data ?? null,
        status: response.status, reason,
        ...(reason === 'processing_error' && { errorName: error instanceof Error ? error.constructor.name : 'Unknown' }),
      }))
      return response
    }
  }
}

function attachmentDisposition(filename: string | null, inline: boolean) {
  const name = filename?.replace(/[/\\\x00-\x1f\x7f]/g, '_').replace(/[\uD800-\uDFFF]/gu, '') || 'attachment'
  const ascii = name.replace(/[^\x20-\x7e]|"/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (value) => '%' + value.charCodeAt(0).toString(16))
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

function verifyAttachmentAudience(actor: ActorContext, origin: string) {
  if (actor.credential === 'oauth' && !actor.audiences?.includes(origin)) throw new UnauthorizedError()
}

export async function downloadAttachment(
  { request, params }: { request: Request; params: { attachmentId: string } },
  getServices: () => Promise<{
    auth: { options: { baseURL?: unknown } }
    authz: Pick<AuthzService, 'authenticate'>
    attachments: Pick<AttachmentService, 'download'>
  }> = getWebRuntime,
) {
  try {
    if (params.attachmentId.length > 128) throw new NotFoundError()
    const { auth, authz, attachments } = await getServices()
    const actor = await authz.authenticate(request.headers)
    verifyAttachmentAudience(actor, String(auth.options.baseURL))
    const result = await attachments.download(actor, { attachmentId: params.attachmentId })
    const inline = result.inline && new URL(request.url).searchParams.get('inline') === '1'
    return new Response(result.body, {
      headers: {
        'Content-Type': inline ? result.attachment.contentType : 'application/octet-stream',
        'Content-Length': String(result.attachment.sizeBytes),
        'Content-Disposition': attachmentDisposition(result.attachment.filename, inline),
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (error) {
    return endpointError(error, 'attachment_download_failed')
  }
}

export async function uploadAttachment({ request }: { request: Request }) {
  try {
    const { auth, authz, attachments } = await getWebRuntime()
    // Session uploads may mutate drafts. Machine credentials do not rely on browser cookies.
    if (!request.headers.has('authorization') && !request.headers.has('x-api-key') &&
        request.headers.get('origin') !== String(auth.options.baseURL)) {
      throw new AppError('forbidden', 'Permission denied', 403)
    }
    const actor = await authz.authenticate(request.headers)
    verifyAttachmentAudience(actor, String(auth.options.baseURL))
    const params = new URL(request.url).searchParams
    const data = draftAttachmentSchema.safeParse({
      inboxId: params.get('inboxId'), draftId: params.get('draftId'), filename: params.get('filename'),
      contentType: request.headers.get('content-type'), contentId: params.get('contentId') ?? undefined,
    })
    if (!data.success || !request.body) throw new ValidationError('Invalid attachment upload')
    const result = await attachments.uploadDraft(actor, data.data, request.body)
    return Response.json(result, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return endpointError(error, 'attachment_upload_failed')
  }
}
