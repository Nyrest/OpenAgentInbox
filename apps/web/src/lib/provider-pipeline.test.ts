import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import { text } from 'node:stream/consumers'
import { PGlite } from '@electric-sql/pglite'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import { AttachmentService, AuthzService, DraftService, MAIL_SEND_JOB, MessageService, ProviderIngressService, ProviderService } from '@openagentinbox/core'
import { claimBackgroundJob, completeBackgroundJob, createDbClient, domains, inboxes, member, messages, organization, runMigrations, user } from '@openagentinbox/db'
import { createOutboundProvider, generateCloudflareEmailWorker, type ProviderDriver, type ProviderFetch } from '@openagentinbox/providers'
import { MemoryStreamingStorage } from '@openagentinbox/storage'
import type { ActorContext } from '@openagentinbox/shared'
import { eq } from 'drizzle-orm'
import { Webhook } from 'standardwebhooks'
import { composeMimeBytes } from '../../../../packages/mail-engine/src/mime'
import { createWebhookHandler } from './mail-routes.server'
// EmailBuilder from https://github.com/cloudflare/api-schemas/blob/main/openapi.json
// and SendEmailRequest from https://github.com/resend/resend-openapi/blob/main/resend.yaml.
// Shared address definitions retained locally. Examples, descriptions and OpenAPI-only annotations omitted.
import schemas from './live-e2e-fixtures/send-schemas.json'

const { db, close } = createDbClient({ pglite: new PGlite() })
const storage = new MemoryStreamingStorage()
const authz = new AuthzService(db, { verifySession: async () => null, verifyApiKey: async () => null, verifyOAuthToken: async () => null })
const providers = new ProviderService(db, authz, { encryptionKey: 'bc'.repeat(32) })
const mail = new MessageService(db, authz, storage)
const drafts = new DraftService(db, authz, mail)
const files = new AttachmentService(db, authz, storage)
const owner: ActorContext = { credential: 'session', userId: 'test', scopes: [] }
const topic = 'arn:aws:sns:us-east-1:123456789012:IncomingEmail'
const signingSecret = 'whsec_' + Buffer.alloc(32, 9).toString('base64')
const workerSecret = 'test-only-worker-signature-fixture'
const certUrl = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-TestFixture_1.pem'
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XftkAAAAASUVORK5CYII=', 'base64')
const pdf = Buffer.from('%PDF-1.4\n%%EOF')
const parts = [
  { filename: 'avatar.png', content: image, contentType: 'image/png', cid: 'img001' },
  { filename: 'document.pdf', content: pdf, contentType: 'application/pdf' },
]
const html = '<p>Original</p><img src="cid:img001">'
const replyHtml = '<p>Reply</p><img src="cid:img001">'
const author = '山田'
const ajv = new AjvJsonSchemaValidator()

beforeAll(async () => {
  await runMigrations(db)
  await db.insert(user).values({ id: owner.userId!, name: 'Test', email: 'test@example.org' })
  await db.insert(organization).values({ id: 'org', name: 'Test', slug: 'test' })
  await db.insert(member).values({ id: 'member', role: 'owner', organizationId: 'org', userId: owner.userId! })
}, 30000)
afterAll(close)

async function configure(driver: ProviderDriver, email: string, fields: Record<string, string>) {
  const { id } = await providers.create(owner, 'org', { driver, fields, name: driver })
  await db.insert(domains).values({ id, organizationId: 'org', name: email.split('@')[1]!, status: 'verified', receiveProviderId: id, sendProviderId: id })
  await db.insert(inboxes).values({ id, organizationId: 'org', domainId: id, email, displayName: author })
  return { id, endpoint: 'https://inbox.example.org/webhooks/providers/' + id }
}

async function mime(from: string, to: string, subject: string, messageId: string) {
  return Buffer.from(await composeMimeBytes({ from: { address: from }, to: [{ address: to }], text: 'Original', html, subject, messageId, attachments: parts }))
}

async function stored(inboxId: string, raw: Buffer, from: string, to: string, subject: string) {
  const rows = await db.select().from(messages).where(eq(messages.inboxId, inboxId))
  const row = rows.find(r => r.subject === subject)!
  expect(row).toMatchObject({ inboxId, fromAddress: from, status: 'received', rawIsOriginal: true })
  expect(row.textBody?.trim()).toBe('Original')
  expect(row.htmlBody).toContain('<p>Original</p>')
  expect(Buffer.from(await new Response(await storage.download(row.rawStorageKey)).arrayBuffer()).equals(raw)).toBe(true)
  const detail = await mail.getMessage(owner, { inboxId, messageId: row.id })
  expect(detail.recipients).toMatchObject([{ email: to, kind: 'to' }])
  expect(detail.attachments).toHaveLength(2)
  expect(detail.attachments.find(a => a.filename === 'avatar.png')).toMatchObject({ contentId: 'img001', sizeBytes: image.length })
  expect(detail.attachments.find(a => a.filename === 'document.pdf')?.sizeBytes).toBe(pdf.length)
  return row
}

async function reply(source: typeof messages.$inferSelect) {
  const inboxId = source.inboxId
  const { id: draftId } = await drafts.create(owner, { inboxId })
  for (const part of parts) {
    await files.uploadDraft(owner, { inboxId, draftId, filename: part.filename, contentId: part.cid, contentType: part.contentType },
      new Blob([part.content]).stream())
  }
  const queued = await mail.reply(owner, { inboxId, messageId: source.id, idempotencyKey: 'reply-' + source.id, draftId,
    textBody: 'Reply', htmlBody: replyHtml })
  const job = await claimBackgroundJob(db, { jobTypes: [MAIL_SEND_JOB], workerId: 'test', leaseMs: 60000 })
  if (!job?.lockToken) throw new Error('Missing reply job')
  expect(job.payload.messageId).toBe(queued.messageId)
  const requests: { url: string; method?: string; body: string }[] = []
  const connection = await providers.getRuntimeConnection('org', source.inboundProviderConnectionId!, 'send')
  const { driver, fields } = connection
  const adapter = createOutboundProvider(driver, fields, {
    fetch: async (url, init) => {
      requests.push({ url: String(url), method: init?.method, body: await new Response(init?.body).text() })
      return Response.json(driver === 'resend' ? { id: 'resend-1' } : { success: true, result: { message_id: '<cf@example.com>',
        queued: [source.fromAddress], delivered: [], suppressed_recipients: [], permanent_bounces: [] } })
    },
    // Capture the SDK's serialized, signed HTTP request after its middleware, before network I/O.
    requestHandler: { handle: async (request: { hostname: string; path: string; method: string; body: string | Uint8Array | NodeJS.ReadableStream }) => {
      const body = typeof request.body === 'string' ? request.body
        : request.body instanceof Uint8Array ? new TextDecoder().decode(request.body) : await text(request.body)
      requests.push({ url: 'https://' + request.hostname + request.path, method: request.method, body })
      return { response: { statusCode: 200, headers: {}, body: Buffer.from('{"MessageId":"ses-1"}') } }
    } },
  })
  await mail.processSend(job, () => adapter)
  await completeBackgroundJob(db, job.id, job.lockToken)
  expect(requests).toHaveLength(1)
  const request = requests[0]!
  expect(request.method).toBe('POST')
  const body = JSON.parse(request.body)
  const headers = { 'In-Reply-To': source.messageId, References: source.messageId }
  const base = { subject: 'Re: ' + source.subject, to: [source.fromAddress], text: 'Reply', html: replyHtml, headers }
  const sender = (await db.select().from(inboxes).where(eq(inboxes.id, inboxId)))[0]!.email
  if (driver === 'ses') {
    expect(request.url).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails')
    expect(body).toEqual({
      FromEmailAddress: '=?UTF-8?B?' + Buffer.from(author).toString('base64') + '?= <' + sender + '>',
      Destination: { ToAddresses: base.to, CcAddresses: [], BccAddresses: [] },
      Content: { Simple: {
        Subject: { Data: base.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: 'Reply', Charset: 'UTF-8' }, Html: { Data: replyHtml, Charset: 'UTF-8' } },
        Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })),
        Attachments: parts.map(p => ({ FileName: p.filename, ContentType: p.contentType, RawContent: p.content.toString('base64'),
          ContentTransferEncoding: 'BASE64', ContentDisposition: p.cid ? 'INLINE' : 'ATTACHMENT', ...(p.cid && { ContentId: p.cid }) })),
      } },
    })
  } else {
    const validate = ajv.getValidator(schemas[driver] as Parameters<typeof ajv.getValidator>[0])
    expect(validate(body).errorMessage).toBeUndefined()
    const attachments = parts.map(p => ({ filename: p.filename, content: p.content.toString('base64'), ...(p.cid && { content_id: p.cid }),
      ...(driver === 'resend' ? { content_type: p.contentType } : { type: p.contentType, disposition: p.cid ? 'inline' : 'attachment' }) }))
    if (driver === 'resend') {
      expect(request.url).toBe('https://api.resend.com/emails')
      expect(body).toEqual({ ...base, from: '"' + author + '" <' + sender + '>', cc: [], bcc: [], attachments })
    } else {
      expect(request.url).toBe('https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send')
      expect(body).toEqual({ ...base, from: { address: sender, name: author }, attachments })
    }
  }
  expect((await mail.getMessage(owner, { inboxId, messageId: queued.messageId })).status).toBe('sent')
}

test('webhook rejections preserve HTTP status and log only safe diagnostics once', async () => {
  const fields = { apiKey: 'fixture', webhookSecret: signingSecret }
  const { id } = await providers.create(owner, 'org', { driver: 'resend', name: 'diagnostics', fields })
  const disabled = await providers.create(owner, 'org', { driver: 'resend', name: 'disabled', fields, enabled: false })
  const handler = createWebhookHandler(async () => ({ providerIngress: new ProviderIngressService(db, storage, providers, mail) }))
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    async function check(providerId: string, status: number, reason: string, body?: string, headers?: HeadersInit) {
      warn.mockClear()
      const request = new Request('https://inbox.example.org/webhooks/providers/' + providerId, { method: 'POST', body, headers })
      const response = await handler({ params: { providerId }, request })
      expect(response.status).toBe(status)
      expect(warn.mock.calls.map(([entry]) => JSON.parse(String(entry)))).toEqual([{
        event: 'provider_webhook_rejected', providerId, status, reason,
      }])
    }
    await check(crypto.randomUUID(), 404, 'unknown_provider')
    await check(disabled.id, 404, 'receive_disabled')
    await check(id, 400, 'invalid_request')
    await check(id, 401, 'invalid_signature', 'sensitive@example.org')
    await check(id, 413, 'too_large', 'x', { 'content-length': '900000' })
    await check(id, 413, 'too_large', 'x'.repeat(512 * 1024 + 1))
  } finally {
    warn.mockRestore()
  }
})

test('Cloudflare email Worker → webhook → stored MIME → structured reply', async () => {
  const to = 'box@worker.example'
  const { id, endpoint } = await configure('cloudflare', to, { apiToken: 'test', accountId: 'acct', webhookSecret: workerSecret })
  const handler = createWebhookHandler(async () => ({ providerIngress: new ProviderIngressService(db, storage, providers, mail) }))
  const from = 'author@example.net'
  const subject = 'こんにちは'
  const raw = await mime(from, to, subject, '<worker@example.net>')
  const script = generateCloudflareEmailWorker({ endpoint })
  const post: ProviderFetch = async (url, init) => {
    const request = new Request(url, init)
    const tampered = new Request(request.clone(), { headers: { ...Object.fromEntries(request.headers), 'x-oai-to': 'attacker@example.net' } })
    expect((await handler({ params: { providerId: id }, request: tampered })).status).toBe(401)
    return handler({ params: { providerId: id }, request })
  }
  const worker = new Function('fetch', script.replace('export default {', 'return {'))(post)
  await worker.email({ from, to, rawSize: raw.length, raw: new Blob([raw]).stream(), setReject: () => { throw new Error('rejected') } },
    { OAI_WEBHOOK_SECRET: workerSecret })
  await reply(await stored(id, raw, from, to, subject))
}, 15000)

test('Resend signed email.received → retrieval and original MIME → reply', async () => {
  // https://resend.com/blog/inbound-emails and /docs/api-reference/emails/retrieve-received-email
  // Align example IDs and substitute a local forwarding domain and a complete raw message.
  const { id, endpoint } = await configure('resend', 'forwarded@resend.example', { apiKey: 'fixture', webhookSecret: signingSecret })
  const emailId = '56761188-7520-42d8-8898-ff6fc54ce618'
  const from = 'onboarding@resend.dev', to = 'delivered@resend.dev', subject = 'Sending this example'
  const messageId = '<111-222-333@email.example.com>'
  const raw = await mime(from, to, subject, messageId)
  const url = 'https://example.resend.com/receiving/raw/' + emailId
  const now = new Date()
  const data = { email_id: emailId, created_at: now.toISOString(), from: 'Acme <' + from + '>', to: [to], cc: [], bcc: [],
    message_id: messageId, subject, attachments: parts.map(p => ({ id: p.filename, filename: p.filename, content_type: p.contentType,
      content_disposition: p.cid ? 'inline' : 'attachment', content_id: p.cid ?? null })) }
  const payload = JSON.stringify({ type: 'email.received', created_at: now.toISOString(), data })
  const svix = 'msg_test'
  const signature = new Webhook(signingSecret).sign(svix, now, payload)
  const request = (body: string) => new Request(endpoint, { method: 'POST', body, headers: {
    'svix-id': svix, 'svix-timestamp': String(Math.floor(now.valueOf() / 1000)), 'svix-signature': signature,
  } })
  const calls: string[] = []
  const providerIngress = new ProviderIngressService(db, storage, providers, mail, {
    fetch: async target => {
      calls.push(String(target))
      return Response.json({ ...data, object: 'email', id: emailId, from, received_for: ['forwarded@resend.example'], headers: { from: data.from },
        reply_to: [], text: 'Original', html, raw: { download_url: url, expires_at: new Date(Date.now() + 60000).toISOString() } })
    },
    download: async target => { calls.push(target); return new Blob([raw]).stream() },
  })
  const handler = createWebhookHandler(async () => ({ providerIngress }))
  const params = { providerId: id }
  expect((await handler({ params, request: request(payload + ' ') })).status).toBe(401)
  expect((await handler({ params, request: request(payload) })).status).toBe(204)
  expect(calls).toEqual(['https://api.resend.com/emails/receiving/' + emailId + '?html_format=cid', url])
  await reply(await stored(id, raw, from, to, subject))
}, 15000)

test('SES signed Received BASE64 and S3 actions → stored MIME → SDK HTTP reply', async () => {
  // Reuse the workspace passkey stack's certificate generator, without a checked-in private key.
  const passkey = createRequire(require.resolve('@better-auth/passkey'))
  const webauthn = createRequire(passkey.resolve('@simplewebauthn/server'))
  const { X509CertificateGenerator } = webauthn('@peculiar/x509')
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
  const keys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: 'CN=sns.us-east-1.amazonaws.com', keys, signingAlgorithm: algorithm,
  })
  const from = 'sender@example.com', to = 'recipient@example.com'
  const bucket = 'my-S3-bucket', objectKey = 'd6iitobk75ur44p8kdnnp7g2n800'
  const { id, endpoint } = await configure('ses', to, { region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture',
    inboundBucket: bucket, inboundTopicArn: topic, eventsTopicArn: topic, format: 'formatted' })
  const s3 = await mime(from, to, 'Example subject', '<s3@example.com>')
  const inline = await mime(from, to, 'Amazon SES Test', '<sns@example.com>')
  const calls: string[] = []
  const providerIngress = new ProviderIngressService(db, storage, providers, mail, {
    fetch: async url => { calls.push(String(url)); return new Response(certificate.toString('pem')) },
    getRawObject: async (name, key) => { calls.push(name + '/' + key); return new Blob([s3]).stream() },
  })
  const handler = createWebhookHandler(async () => ({ providerIngress }))
  async function post(payload: object, tamper = false) {
    const envelope = { Message: JSON.stringify(payload), MessageId: crypto.randomUUID(), Timestamp: new Date().toISOString(),
      TopicArn: topic, Type: 'Notification' }
    const canonical = Object.entries(envelope).map(([k, v]) => k + '\n' + v + '\n').join('')
    const signature = await crypto.subtle.sign(algorithm, keys.privateKey, new TextEncoder().encode(canonical))
    if (tamper) envelope.Message += ' '
    const request = new Request(endpoint, { method: 'POST', body: JSON.stringify({ ...envelope, SigningCertURL: certUrl,
      SignatureVersion: '2', Signature: Buffer.from(signature).toString('base64') }) })
    return (await handler({ params: { providerId: id }, request })).status
  }
  // AWS receiving-email-action-lambda-event.html and receiving-email-notifications-examples.html.
  // Substitute complete MIME for the truncated sample and use a common fixture topic.
  const received = { notificationType: 'Received', mail: { messageId: 'sns-test', source: from, destination: [to] },
    receipt: { recipients: [to], action: { type: 'SNS', topicArn: topic, encoding: 'BASE64' } }, content: inline.toString('base64') }
  expect(await post(received)).toBe(204)
  expect(await post(received, true)).toBe(401)
  expect(await post({ notificationType: 'Received', mail: { messageId: objectKey, source: from, destination: [to] },
    receipt: { recipients: [to], action: { type: 'S3', topicArn: topic, bucketName: bucket, objectKey } } })).toBe(204)
  expect(calls).toEqual([certUrl, bucket + '/' + objectKey])
  await stored(id, s3, from, to, 'Example subject')
  await reply(await stored(id, inline, from, to, 'Amazon SES Test'))
}, 15000)
