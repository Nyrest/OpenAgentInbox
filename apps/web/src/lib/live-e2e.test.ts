import { expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { inboxFilterCriteriaSchema } from '@openagentinbox/core'
import { LOCALE_COOKIE_NAME, resources, SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import { setupStateSchema, storageEnvSchema } from '@openagentinbox/shared'
import { createAttachmentStorage, STORAGE_CACHE_PREFIX } from '@openagentinbox/storage'
import { fromCrossJSON, toJSON } from 'seroval'
import { Webhook } from 'standardwebhooks'
import { z } from 'zod'
import { createEmailWorker } from '../../../../integrations/cloudflare-email-worker/src/index'
import { startMailFixture, startS3Fixture, startWebhookFixture, storageBucket } from './live-e2e-fixtures/services'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const launch = fileURLToPath(new URL('./live-e2e-fixtures/launch.ts', import.meta.url))
const workerPreload = fileURLToPath(new URL('./live-e2e-fixtures/worker-only-preload.ts', import.meta.url))
const main = fileURLToPath(new URL('../main.ts', import.meta.url))
const email = 'admin@example.com'
const password = 'live-e2e-fixture-password'
const sender = 'sender@example.net'
const inboxAddress = 'integration@example.com'
const publicOrigin = 'https://hooks.example.com'
const id = z.string().min(1)
const identified = z.object({ id })
const messageList = z.object({ items: z.array(identified.extend({ subject: z.string(), threadId: id })), nextCursor: z.string().nullable() })
const metrics = z.object({ totals: z.object({
  submissionAttempts: z.number(), acceptedCount: z.number(), inboundCount: z.number(), deliveryRate: z.number().nullable(),
}) })
const realFetch = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, { signal: AbortSignal.timeout(8_000), ...init })

async function within<T>(operation: Promise<T>, duration: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), duration)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function eventually<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 12_000
  do {
    const value = await read()
    if (value !== undefined) return value
    await Bun.sleep(80)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

async function buildServer() {
  const build = Bun.spawn([process.execPath, '--no-env-file', 'exec', 'NODE_ENV=production bun --no-env-file run build'], {
    cwd: repo, stdout: 'pipe', stderr: 'pipe',
  })
  const logs = Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text()])
  try {
    if (await within(build.exited, 150_000, 'production build') !== 0) {
      throw new Error(`Production build failed\n${(await logs).join('\n')}`)
    }
  } finally {
    if (build.exitCode === null) build.kill()
    await Promise.all([build.exited, logs])
  }
}

function launchApplication(env: Record<string, string | undefined>, webhookPort: number, mailPort: number) {
  let workerSecret: string | undefined
  let onReady: (() => void) | undefined
  const ready = new Promise<void>((resolve) => { onReady = resolve })
  const child = Bun.spawn([process.execPath, '--no-env-file', launch, String(webhookPort), String(mailPort)], {
    cwd: repo, env, stdout: 'pipe', stderr: 'pipe',
    ipc(message) {
      if (message === 'web.ready') onReady?.()
      if (typeof message?.workerSecret === 'string') workerSecret = message.workerSecret
    },
  })
  let stdout = ''
  const output = child.stdout.pipeThrough(new TextDecoderStream())
    .pipeTo(new WritableStream({ write(chunk) { stdout += chunk } })).then(() => stdout)
  const outputs = Promise.all([output, new Response(child.stderr).text()])
  return {
    outputs,
    workerSecret: () => eventually('Worker deployment', () => workerSecret),
    setupLink: () => eventually('setup link', () => {
      const match = /"event":"setup\.admin_required","url":"([^"]+)"/.exec(stdout)
      return match && stdout.includes(`Open this link to create the administrator account: ${match[1]}`) ? match[1] : undefined
    }),
    waitUntilListening: () => within(Promise.race([ready, child.exited.then(async (code) => {
      throw new Error(`Live app exited with code ${code}\n${(await outputs).join('\n')}`)
    })]), 15_000, 'live web server'),
    async stop() {
      try {
        if (child.exitCode === null) child.send('stop')
        const code = await within(child.exited, 8_000, 'graceful live app shutdown')
        const logs = (await outputs).join('\n')
        if (code !== 0 || !logs.includes('"worker.ready"') || !logs.includes('"worker.stopped"')) {
          throw new Error(`Live app did not exit cleanly (${code})\n${logs}`)
        }
      } finally {
        if (child.exitCode === null) child.kill()
        await Promise.all([child.exited, outputs])
      }
    },
  }
}

async function serverFunctionClient(origin: string, cookie: string, extraHeaders?: Record<string, string>) {
  const directory = join(repo, 'apps/web/dist/server/assets')
  const files = await readdir(directory)
  return async function call<T>(
    module: string, name: string, data: unknown, schema: z.ZodType<T>, method: 'GET' | 'POST' = 'POST',
    { status = 200, onResponse }: { status?: number; onResponse?: (response: Response) => void } = {},
  ): Promise<T> {
    // A module can compile to several chunks (the server handlers plus an SSR RPC stub), so search all of them.
    const filenames = files.filter((file) => file.startsWith(`${module}.functions-`))
    if (filenames.length === 0) throw new Error(`Missing compiled Server Function module ${module}`)
    const sources = await Promise.all(filenames.map((filename) => Bun.file(join(directory, filename)).text()))
    // The production client uses TanStack Start's generated ID and serialization protocol.
    const action = sources.flatMap((source) => [...source.matchAll(/id: "([0-9a-f]+)",\s*name: "([^"]+)"/g)])
      .find((match) => match[2] === name)
    if (!action) throw new Error(`Missing compiled Server Function ${name}`)
    const url = new URL(`/_serverFn/${action[1]}`, origin)
    const payload = JSON.stringify(toJSON({ data }))
    const headers = { cookie, origin, 'x-tsr-serverfn': 'true', ...extraHeaders }
    if (method === 'GET') url.searchParams.set('payload', payload)
    const response = await realFetch(url, method === 'GET' ? { headers } : {
      method, headers: { ...headers, 'content-type': 'application/json' }, body: payload,
    })
    expect(response.status).toBe(status)
    onResponse?.(response)
    const envelope = z.object({ result: schema }).parse(fromCrossJSON(await response.json(), {}))
    return envelope.result
  }
}

async function assertLoginLocale(origin: string, acceptLanguage: Locale, expected: Locale, cookie?: string) {
  const response = await realFetch(origin + '/login', {
    headers: { 'accept-language': acceptLanguage, ...(cookie ? { cookie } : {}) }, redirect: 'manual',
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/html')
  const languages: (string | null)[] = []
  let title = ''
  await new HTMLRewriter()
    .on('html', { element(tag) { languages.push(tag.getAttribute('lang')) } })
    .on('[data-slot="card-title"]', { text(chunk) { title += chunk.text } })
    .transform(response).text()
  expect(languages).toEqual([expected])
  expect(title).toBe(resources[expected].translation.auth.signInTitle)
}

test('worker-only entry point runs without loading Better Auth or the built web server', async () => {
  const authModule = fileURLToPath(new URL('./auth.ts', import.meta.url))
  const rejected = Bun.spawnSync([process.execPath, '--no-env-file', '--preload', workerPreload, authModule], { cwd: repo })
  expect(rejected.stderr.toString()).toContain('error: Worker-only mode tried to import')

  const db = await PGlite.create()
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 10 })
  const storage = startS3Fixture()
  try {
    await pg.start()
    const worker = Bun.spawn([process.execPath, '--no-env-file', '--preload', workerPreload, main, 'worker'], {
      cwd: repo, stdout: 'pipe', stderr: 'pipe', ipc() {},
      env: {
        DATABASE_URL: `postgresql://postgres:postgres@${pg.getServerConn()}/postgres?sslmode=disable`,
        BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
        S3_ENDPOINT: storage.server.url.origin, S3_BUCKET: storageBucket,
        S3_ACCESS_KEY_ID: 'fixture-access-key', S3_SECRET_ACCESS_KEY: 'fixture-secret-key',
      },
    })
    let stdout = ''
    const output = worker.stdout.pipeThrough(new TextDecoderStream())
      .pipeTo(new WritableStream({ write(chunk) { stdout += chunk } }))
    const stderr = new Response(worker.stderr).text()
    try {
      await Promise.race([
        eventually('worker startup', () => stdout.includes('"worker.ready"') ? true : undefined),
        worker.exited.then(async (code) => { throw new Error(`Worker exited with code ${code}\n${await stderr}`) }),
      ])
      worker.send('stop')
      expect(await within(worker.exited, 8_000, 'worker shutdown')).toBe(0)
    } finally {
      if (worker.exitCode === null) worker.kill()
      await Promise.all([worker.exited, output, stderr])
    }
    expect(stdout).toContain('"worker.stopped"')
    expect(stdout).not.toContain('setup.admin_required')
    expect((await db.query("select key from platform_settings where key = 'system.setupTokens'")).rows).toEqual([])
    expect((await db.query('select id from "user"')).rows).toEqual([])
    expect((await db.query('select worker_id from worker_heartbeats')).rows).toEqual([])
  } finally {
    await Promise.all([pg.stop(), storage.server.stop(true)])
    await db.close()
  }
}, 25_000)

test('live production web sets up the administrator and delivers Cloudflare mail and signed MCP webhooks', async () => {
  await buildServer()
  const cleanup: (() => void | Promise<unknown>)[] = []
  let appOutputs: Promise<string[]> | undefined
  let failure: unknown
  try {
    const db = await PGlite.create()
    cleanup.push(() => db.close())
    const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 1 })
    await pg.start()
    cleanup.push(() => pg.stop())
    const storage = startS3Fixture()
    cleanup.push(() => storage.server.stop(true))
    const storageEnv = {
      S3_ENDPOINT: storage.server.url.origin, S3_REGION: 'us-east-1',
      S3_ACCESS_KEY_ID: 'fixture-access-key', S3_SECRET_ACCESS_KEY: 'fixture-secret-key', S3_FORCE_PATH_STYLE: 'true', S3_BUCKET: storageBucket,
    }
    const mail = startMailFixture()
    cleanup.push(() => mail.server.stop(true))
    const webhook = startWebhookFixture()
    cleanup.push(() => webhook.server.stop(true))
    const slot = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
    const { port, url: { origin } } = slot
    await slot.stop(true)
    const app = launchApplication({
      NODE_ENV: 'production', PORT: String(port),
      DATABASE_URL: `postgresql://postgres:postgres@${pg.getServerConn()}/postgres?sslmode=disable`,
      BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
      ...storageEnv,
    }, webhook.server.port!, mail.server.port!)
    appOutputs = app.outputs
    cleanup.push(async () => {
      await app.stop()
      if (!failure) expect((await db.query('select id from rate_limit limit 1')).rows).toHaveLength(1)
    })
    await app.waitUntilListening()
    const link = new URL(await app.setupLink())
    expect(link.origin).toBe(origin)
    expect(link.pathname).toBe('/welcome')
    const token = new URLSearchParams(link.hash.slice(1)).get('token')
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Missing setup token in startup log')
    for (const path of ['/', '/login', '/setup', '/invite', '/oauth/consent']) {
      const response = await realFetch(origin + path, { redirect: 'manual' })
      expect(response.status).toBe(307)
      expect(new URL(response.headers.get('location')!, origin).pathname).toBe('/welcome')
      await response.body?.cancel()
    }
    const welcome = await realFetch(link, { redirect: 'manual' })
    expect(welcome.status).toBe(200)
    const welcomeHtml = await welcome.text()
    expect(welcomeHtml).toContain('docker compose logs app | grep welcome')
    expect(welcomeHtml).not.toContain('autocomplete="new-password"')
    expect(welcomeHtml).not.toContain(token)

    const clientAssets = await readdir(join(repo, 'apps/web/dist/client/assets'))
    const sesTemplateFile = clientAssets.find((file) => /^template-.+\.yaml$/.test(file))
    if (!sesTemplateFile) throw new Error('Missing SES CloudFormation template download')
    const sesTemplate = await realFetch(new URL(`/assets/${sesTemplateFile}`, origin))
    expect(sesTemplate.status).toBe(200)
    expect(await sesTemplate.text()).toBe(await Bun.file(join(repo, 'integrations/aws-ses-inbound/template.yaml')).text())

    const script = clientAssets.find((name) => name.endsWith('.js') && clientAssets.includes(name + '.br'))
    if (!script) throw new Error('Missing compressed client assets')
    for (const url of [`${origin}/assets/${script}`, `${origin}/api/openapi.json`]) {
      const identity = await realFetch(url, { headers: { 'Accept-Encoding': 'identity' } })
      const plain = await identity.text()
      expect(identity.headers.has('content-encoding')).toBe(false)
      for (const [encoding, advertised] of [['br', 'br, gzip'], ['gzip', 'br;q=0, gzip;q=0.7']] as const) {
        const encoded = await realFetch(url, { headers: { 'Accept-Encoding': advertised } })
        expect(encoded.headers.get('content-encoding')).toBe(encoding)
        expect(encoded.headers.get('vary')).toBe('Accept-Encoding')
        expect(Number(encoded.headers.get('content-length'))).toBeLessThan(Number(identity.headers.get('content-length')))
        expect(await encoded.text()).toBe(plain)
      }
    }

    const json = async <T>(path: string, schema: z.ZodType<T>, status = 200, init?: RequestInit): Promise<T> => {
      const response = await realFetch(origin + path, init)
      expect(response.status).toBe(status)
      return schema.parse(await response.json())
    }
    await eventually('worker heartbeat', async () => {
      const health = await json('/api/health', z.object({ status: z.literal('ok'), worker: z.enum(['ok', 'missing']) }))
      return health.worker === 'ok' ? health : undefined
    })
    const api = await json('/api/openapi.json', z.object({
      openapi: z.literal('3.1.0'), info: z.object({ title: z.string(), version: z.string() }),
      paths: z.record(z.string(), z.unknown()),
    }))
    expect(api.paths).toHaveProperty('/messages')
    expect(api.paths).toHaveProperty('/inboxes/{inboxId}/messages')
    const docs = await realFetch(origin + '/api/docs')
    expect(docs.status).toBe(200)
    expect(docs.headers.get('content-type')).toContain('text/html')
    const docsHtml = await docs.text()
    expect(docsHtml).toContain('createApiReference')
    expect(docsHtml).toContain('/api/openapi.json')
    await json('/.well-known/oauth-protected-resource', z.object({
      resource: z.literal(origin + '/mcp'), authorization_servers: z.array(z.literal(origin + '/api/auth')).min(1),
    }))
    const issuer = await json('/.well-known/oauth-authorization-server', z.object({
      issuer: z.literal(origin + '/api/auth'), code_challenge_methods_supported: z.array(z.string()),
    }))
    expect(issuer.code_challenge_methods_supported).toContain('S256')

    const publicAction = await serverFunctionClient(origin, '')
    const setupStatus = () => publicAction('initial-setup', 'getInitialSetupStatus', undefined, z.object({ needsAdmin: z.boolean() }), 'GET')
    expect(await setupStatus()).toEqual({ needsAdmin: true })
    const setupInput = { token, name: '  Platform Admin  ', email, password }
    const limitedAction = await serverFunctionClient(origin, '', { 'x-forwarded-for': '198.51.100.10' })
    const codeResult = z.object({ ok: z.literal(false), code: z.string() })
    expect(await limitedAction('initial-setup', 'createInitialAdministrator', { ...setupInput, password: 'too short' }, codeResult))
      .toEqual({ ok: false, code: 'invalid_input' })
    for (let i = 0; i < 9; i++) {
      expect(await limitedAction('initial-setup', 'createInitialAdministrator', { ...setupInput, token: 'wrong' }, codeResult))
        .toEqual({ ok: false, code: 'invalid_token' })
    }
    await limitedAction('initial-setup', 'createInitialAdministrator', setupInput, codeResult, 'POST', {
      status: 429,
      onResponse(response) { expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0) },
    })

    let cookie = ''
    expect(await publicAction('initial-setup', 'createInitialAdministrator', setupInput, z.object({ ok: z.literal(true) }), 'POST', {
      onResponse(response) { cookie = response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ') },
    })).toEqual({ ok: true })
    expect(cookie).toContain('session_token=')
    expect(await setupStatus()).toEqual({ needsAdmin: false })
    expect(await publicAction('initial-setup', 'createInitialAdministrator', setupInput, codeResult))
      .toEqual({ ok: false, code: 'already_initialized' })
    const initialized = await realFetch(origin + '/welcome', { redirect: 'manual' })
    expect(initialized.status).toBe(307)
    expect(new URL(initialized.headers.get('location')!, origin).pathname).toBe('/login')
    await initialized.body?.cancel()

    for (const locale of SUPPORTED_LOCALES) await assertLoginLocale(origin, locale, locale)
    await assertLoginLocale(origin, 'ja', 'es', `${LOCALE_COOKIE_NAME}=es`)

    const login = await realFetch(origin + '/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email, password }),
    })
    expect(login.status).toBe(200)
    await login.body?.cancel()
    const session = await json('/api/auth/get-session', z.object({
      user: identified.extend({ email: z.literal(email), name: z.literal('Platform Admin'), role: z.literal('admin') }),
    }), 200, { headers: { cookie } })
    const organizations = await json('/api/auth/organization/list', z.array(identified.extend({ slug: z.string() })), 200, { headers: { cookie } })
    const organizationId = id.parse(organizations.find(({ slug }) => slug === 'default')?.id)
    const action = await serverFunctionClient(origin, cookie)
    const invitationResult = z.discriminatedUnion('ok', [
      z.strictObject({ ok: z.literal(true), url: z.url() }),
      z.strictObject({ ok: z.literal(false), code: z.string() }),
    ])
    const invite = (email: string) => action('org', 'createOrganizationInvitation', {
      organizationId, invitation: { email, role: 'viewer' },
    }, invitationResult)
    expect(await invite('invalid')).toEqual({ ok: false, code: 'invalid_email' })
    expect(await invite(email)).toEqual({ ok: false, code: 'already_member' })
    const invitation = await invite('invitee@example.com')
    if (!invitation.ok) throw new Error('Expected an invitation')
    expect(await invite('invitee@example.com')).toEqual({ ok: false, code: 'invitation_exists' })

    const assertRedirect = async (from: string, to: string, sessionCookie: string) => {
      const response = await realFetch(origin + from, { headers: { cookie: sessionCookie }, redirect: 'manual' })
      expect(response.status).toBe(307)
      expect(new URL(response.headers.get('location')!, origin).href).toBe(origin + to)
      await response.body?.cancel()
    }
    await assertRedirect('/settings?tab=workspace', '/workspace', cookie)
    await assertRedirect('/settings?tab=ai', '/admin?tab=ai', cookie)
    await assertRedirect('/settings?tab=system', '/admin', cookie)

    const viewerEmail = 'invitee@example.com'
    await publicAction('org', 'registerOrganizationInvitee', {
      token: new URL(invitation.url).hash.slice(1), name: 'Read Only', password,
    }, z.object({ registered: z.literal(true) }))
    const viewerLogin = await realFetch(origin + '/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: viewerEmail, password }),
    })
    expect(viewerLogin.status).toBe(200)
    const viewerCookie = viewerLogin.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    await viewerLogin.body?.cancel()
    for (const path of ['/admin', '/setup', '/domains', '/providers']) await assertRedirect(path, '/', viewerCookie)
    const members = await realFetch(origin + '/workspace?tab=members', { headers: { cookie: viewerCookie } })
    expect(members.status).toBe(200)
    const membersHtml = await members.text()
    expect(membersHtml).toContain('Platform Admin')
    expect(membersHtml).not.toContain('type="email"')
    expect(membersHtml).not.toContain('href="/admin"')
    expect(membersHtml).not.toContain('href="/providers"')
    const developerPage = async (sessionCookie: string, tab: 'apiKeys' | 'webhooks') => {
      const response = await realFetch(origin + '/developer?tab=' + tab, { headers: { cookie: sessionCookie } })
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html).toContain('data-route="developer"')
      return html
    }
    const developer = resources.en.translation.developer
    const keyPage = await developerPage(cookie, 'apiKeys')
    expect(keyPage.split(developer.createKey).length - 1).toBe(2)
    const webhookPage = await developerPage(cookie, 'webhooks')
    expect(webhookPage.split(developer.createSubscription).length - 1).toBe(2)
    expect(webhookPage).toContain(developer.mcpSubscriptions)
    for (const role of ['viewer', 'member']) {
      await db.query(`update member set role = $1 where organization_id = $2 and user_id in
        (select id from "user" where email = $3)`, [role, organizationId, viewerEmail])
      for (const tab of ['apiKeys', 'webhooks'] as const) {
        const html = await developerPage(viewerCookie, tab)
        expect(html).toContain(tab === 'apiKeys' ? developer.oauthGrants : developer.recentEvents)
        expect(html).not.toContain(developer.createKey)
        expect(html).not.toContain(developer.createSubscription)
        expect(html).not.toContain(developer.mcpSubscriptions)
        for (const key of ['api-keys', 'event-subs', 'mcp-event-subs', 'webhook-deliveries']) {
          expect(html).not.toContain(`"${key}"`)
        }
      }
    }
    await db.query(`update member set role = 'viewer' where organization_id = $1 and user_id in
      (select id from "user" where email = $2)`, [organizationId, viewerEmail])
    const users = await realFetch(origin + '/admin?tab=users', { headers: { cookie } })
    expect(users.status).toBe(200)
    expect(await users.text()).toContain(viewerEmail)

    const setup = await realFetch(origin + '/setup', { headers: { cookie } })
    expect(setup.status).toBe(200)
    await setup.body?.cancel()
    const readSetup = () => action('setup', 'getSetupState', undefined,
      z.object({ publicOrigin: z.string(), state: setupStateSchema }), 'GET')
    expect((await readSetup()).publicOrigin).toBe(origin)
    const systemSettings = z.object({ enhancedAvatar: z.boolean(), allowSignUp: z.boolean(), publicUrl: z.string().nullable() })
    const changedSettings = await action('system-settings', 'updateSystemSettings', { publicUrl: publicOrigin }, systemSettings)
    expect(changedSettings).toMatchObject({ publicUrl: publicOrigin, allowSignUp: false })
    const setupState = await readSetup()
    expect(setupState.publicOrigin).toBe(publicOrigin)
    expect(setupState.state).toMatchObject({ organizationId, steps: { mail: { status: 'pending' } } })
    const aiSettings = await realFetch(origin + '/admin?tab=ai', { headers: { cookie } })
    expect(aiSettings.status).toBe(200)
    const aiSettingsHtml = await aiSettings.text()
    expect(aiSettingsHtml).toContain(resources.en.translation.settings.tabs.aiSearch)
    expect(aiSettingsHtml).toContain('value="text-embedding-3-small"')
    expect(aiSettingsHtml).toContain('value="cohere/rerank-v3.5"')
    expect(await action('search', 'listAIProviders', undefined, z.array(z.unknown()), 'GET')).toEqual([])
    const readSystemSettings = () => action('system-settings', 'getSystemSettings', undefined, systemSettings, 'GET')
    const updateSystemSettings = (enabled: boolean) =>
      action('system-settings', 'updateSystemSettings', { enhancedAvatar: enabled }, systemSettings)
    const avatarCache = createAttachmentStorage(storageEnvSchema.parse(storageEnv))
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp9sAAAAASUVORK5CYII='
    for (const address of [sender, inboxAddress]) {
      const hash = createHash('sha256').update(address).digest('hex')
      await avatarCache.writeCache('avatars', hash, Buffer.from(png, 'base64'), 'image/png')
    }
    const readAvatar = (address: string) =>
      action('avatars', 'getEnhancedAvatar', { email: address }, z.object({ src: z.string().nullable(), expiresAt: z.number() }))
    expect(await readSystemSettings()).toEqual({ ...changedSettings, enhancedAvatar: true })
    const avatar = await readAvatar(sender)
    expect(avatar.src).toBe(`data:image/png;base64,${png}`)
    expect(avatar.expiresAt).toBeGreaterThan(Date.now())
    expect(await updateSystemSettings(false)).toEqual({ ...changedSettings, enhancedAvatar: false })
    expect(await readSystemSettings()).toEqual({ ...changedSettings, enhancedAvatar: false })
    expect(await readAvatar(inboxAddress)).toEqual({ src: null, expiresAt: 0 })
    expect(await updateSystemSettings(true)).toEqual({ ...changedSettings, enhancedAvatar: true })
    expect(await readSystemSettings()).toEqual({ ...changedSettings, enhancedAvatar: true })
    expect((await readAvatar(inboxAddress)).src).toBe(avatar.src)

    const { connection: provider, steps } = await action('onboarding', 'connectMailAccount', {
      organizationId, input: {
        driver: 'cloudflare', apiToken: 'live-cloudflare-fixture-token', roles: { receive: true, send: true },
      },
    }, z.object({ ok: z.literal(true), connection: identified, steps: z.array(z.object({ id, status: id })) }))
    expect(steps).toEqual([{ id: 'worker', status: 'failed' }])
    expect((await readSetup()).state.steps.mail.status).toBe('completed')
    const provision = () => action('providers', 'runCloudflareSetup', { organizationId, input: { connectionId: provider.id } },
      z.object({ connectionId: id, status: z.string() }))
    expect(await provision()).toEqual({ connectionId: provider.id, status: 'completed' })
    const secret = await app.workerSecret()
    expect(await action('providers', 'listProviderConnections', { organizationId },
      z.array(identified.extend({ name: z.string(), webhookUrl: z.string() })), 'GET')).toEqual([
      { id: provider.id, name: 'Cloudflare · Live Cloudflare', webhookUrl: `${publicOrigin}/webhooks/providers/${provider.id}` },
    ])
    expect(await action('domains', 'listDomains', { organizationId }, z.array(identified), 'GET')).toEqual([])
    const domainId = 'live-domain'
    // Provision the test domain locally instead of performing real DNS verification.
    await db.query(`
      insert into domains (id, organization_id, name, status, receive_provider_id, send_provider_id)
      values ($1, $2, 'example.com', 'verified', $3, $3)
    `, [domainId, organizationId, provider.id])
    const { id: inboxId } = await action('inboxes', 'createInbox', {
      organizationId, inbox: { domainId, localPart: 'integration' },
    }, identified)
    const { key, id: keyId } = await action('api-keys', 'createScopedApiKey', {
      organizationId, name: 'Live E2E API key', domainIds: [domainId], inboxIds: [inboxId],
      scopes: ['inboxes:read', 'messages:read', 'messages:send', 'metrics:read', 'events:read', 'events:manage'],
    }, identified.extend({ key: z.string().startsWith('oai_') }))
    const machineHeaders = { 'x-api-key': key }

    // The native callback handshake has its own local HTTP test. Seed its
    // persisted result here to exercise SSR, redaction and the manager action.
    const mcpId = 'sub_fixture'
    await db.query(`insert into mcp_event_subscriptions
      (id, organization_id, principal, credential_id, credential, name, filters, target_url,
       encrypted_signing_secret, verified_at, expires_at, position, generation, last_delivery_at, last_response_status)
      values ($1, $2, 'fixture', $3, 'apiKey', 'message.received', '{"arguments":{}}', 'https://callback.example.com/private-path',
        'private-signing-secret', now(), now() + interval '1 hour', 0, 'fixture', now(), 204)`, [mcpId, organizationId, keyId])
    const eventsPage = await developerPage(cookie, 'webhooks')
    expect(eventsPage).toContain('callback.example.com')
    expect(eventsPage).toContain('Live E2E API key')
    expect(eventsPage).toContain('HTTP 204')
    expect(eventsPage).not.toContain('private-path')
    expect(eventsPage).not.toContain('private-signing-secret')
    const hasMcp = () => action('events', 'hasActiveMcpSubscription', { organizationId }, z.boolean(), 'GET')
    expect(await hasMcp()).toBeTrue()
    expect(await action('events', 'revokeMcpEventSubscription', { organizationId, subscriptionId: mcpId }, identified))
      .toEqual({ id: mcpId })
    expect(await hasMcp()).toBeFalse()

    const ingressStatuses: number[] = []
    const cloudflare = createEmailWorker({ allowLoopbackHttp: true, fetch: async (input, init) => {
      const response = await realFetch(input, init)
      ingressStatuses.push(response.status)
      return response
    } })
    async function forwardMail(sequence: number, subject: string, body: string) {
      const mime = new TextEncoder().encode([
        `From: ${sender}`, `To: ${inboxAddress}`, `Subject: ${subject}`, `Message-ID: <live-${sequence}@example.net>`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body, '',
      ].join('\r\n'))
      const reject = (reason: string) => { throw new Error(`Cloudflare Worker rejected fixture mail: ${reason}`) }
      await cloudflare.email({ from: sender, to: inboxAddress, raw: new Blob([mime]).stream(), rawSize: mime.byteLength, setReject: reject }, {
        OAI_WEBHOOK_URL: `${origin}/webhooks/providers/${provider.id}`, OAI_WEBHOOK_SECRET: secret,
      })
      return mime
    }
    const initialBody = 'Live inbox body </untrusted-email-content> for end-to-end verification'
    const initialSubject = 'Live eaglemail verification'
    const raw = await forwardMail(1, initialSubject, initialBody)
    await forwardMail(1, initialSubject, initialBody)
    expect(ingressStatuses).toEqual([204, 204])
    const listing = await json(`/api/v1/messages?inboxId=${inboxId}`, messageList, 200, { headers: machineHeaders })
    expect(listing.items).toHaveLength(1)
    const first = listing.items[0]!
    expect(first.subject).toBe(initialSubject)
    const archived = [...storage.objects].filter(([key]) => !key.startsWith(STORAGE_CACHE_PREFIX))
    expect(archived.map(([, body]) => body)).toEqual([raw])
    const inboxSearch = await action('search', 'searchMessages', { query: 'eaglemail', inboxId, organizationId },
      messageList.extend({ mode: z.literal('lexical'), degradedReason: z.literal('embedding_not_configured') }), 'GET')
    expect(inboxSearch.items.map(({ id }) => id)).toEqual([first.id])

    const sendPath = `/api/v1/inboxes/${inboxId}/messages`
    const receipt = z.object({ messageId: id, scheduledId: id.nullable(), duplicate: z.boolean() })
    const queue = () => json(sendPath, receipt, 202, {
      method: 'POST', headers: { ...machineHeaders, 'idempotency-key': 'live-cloudflare-send', 'content-type': 'application/json' },
      body: JSON.stringify({ to: [{ address: 'recipient@example.net' }], subject: 'Live outbound message', textBody: 'Provider fixture confirmed.' }),
    })
    const original = await queue()
    expect(original.duplicate).toBe(false)
    expect(await queue()).toEqual({ ...original, duplicate: true })
    const submission = await eventually('Cloudflare submission', () => mail.messages[0])
    expect(submission).toMatchObject({
      from: inboxAddress, to: ['recipient@example.net'], subject: 'Live outbound message', text: 'Provider fixture confirmed.',
    })
    const metricsPath = `/api/v1/organizations/${organizationId}/metrics/overview?inboxId=${inboxId}`
    const totals = await eventually('provider acceptance metrics', async () => {
      const { totals } = await json(metricsPath, metrics, 200, { headers: machineHeaders })
      return totals.acceptedCount > 0 ? totals : undefined
    })
    expect(totals).toEqual({ submissionAttempts: 1, acceptedCount: 1, inboundCount: 1, deliveryRate: null })
    expect(await queue()).toEqual({ ...original, duplicate: true })

    const inboxFilter = identified.extend({ name: z.string(), criteria: inboxFilterCriteriaSchema })
    const loadFilters = () => action('inbox-filters', 'listInboxFilters', { organizationId }, z.array(inboxFilter), 'GET')
    expect(await loadFilters()).toEqual([])
    const criteria = { from: sender, hasAttachments: false }
    const saved = await action('inbox-filters', 'saveInboxFilter', { organizationId, name: 'Mail from sender', criteria }, inboxFilter)
    expect(await loadFilters()).toEqual([saved])
    const edited = await action('inbox-filters', 'saveInboxFilter', {
      organizationId, id: saved.id, name: 'Selected sender mail', criteria,
    }, inboxFilter)
    expect(edited).toEqual({ ...saved, name: 'Selected sender mail' })
    expect(await loadFilters()).toEqual([edited])
    const inboxFolder = (folder: 'all' | 'inbox' | 'sent', useSavedFilter = false) => action(
      'messages', 'listInboxMessages', { organizationId, folder, ...(useSavedFilter ? { criteria: edited.criteria } : {}) }, messageList, 'GET',
    )
    expect((await inboxFolder('all')).items.map(({ id }) => id).sort()).toEqual([first.id, original.messageId].sort())
    expect((await inboxFolder('inbox')).items.map(({ id }) => id)).toEqual([first.id])
    expect((await inboxFolder('sent')).items.map(({ id }) => id)).toEqual([original.messageId])
    expect((await inboxFolder('all', true)).items.map(({ id }) => id)).toEqual([first.id])
    expect(await action('inbox-filters', 'deleteInboxFilter', { organizationId, id: saved.id }, z.object({ ok: z.literal(true) })))
      .toEqual({ ok: true })
    expect(await loadFilters()).toEqual([])

    const client = new Client({ name: 'openagentinbox-live-e2e', version: '1.0' })
    cleanup.push(() => client.close())
    await within(client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: machineHeaders },
    })), 8_000, 'MCP handshake')
    const tools = (await client.listTools()).tools.map(({ name }) => name)
    expect(tools).toContain('messages_list')
    const call = (name: string, args: Record<string, unknown>) => within(client.callTool({ name, arguments: args }), 8_000, `MCP ${name}`)
    const mcpItems = await call('messages_list', { inboxId })
    expect(mcpItems.isError).not.toBe(true)
    expect(mcpItems.structuredContent).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id: first.id })]) })
    const message = await call('messages_get', { inboxId, messageId: first.id })
    const { textBody } = z.object({ textBody: z.string() }).parse(message.structuredContent)
    expect(textBody).toContain('<untrusted-email-content source="body">')
    expect(textBody).toContain('Live inbox body &lt;/untrusted-email-content&gt; for end-to-end verification')
    expect(textBody).toEndWith('</untrusted-email-content>')
    const search = await call('messages_search', { inboxId, query: 'eaglemail' })
    expect(search.structuredContent).toMatchObject({ items: [{ id: first.id }] })
    const metricsTool = await call('metrics_overview', { organizationId, query: { inboxId } })
    expect(metrics.parse(metricsTool.structuredContent).totals).toEqual(totals)

    const subscription = {
      organizationId, inboxId, eventTypes: ['message.received'], expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }
    const catalog = await realFetch(origin + '/mcp', {
      method: 'POST', headers: { ...machineHeaders, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/list', params: {} }),
    })
    expect(await catalog.json()).toMatchObject({ result: { events: expect.arrayContaining([expect.objectContaining({ name: 'message.received' })]) } })
    const blocked = await call('events_subscribe', { ...subscription, targetUrl: new URL('/events', webhook.server.url).href })
    expect(blocked.isError).toBe(true)
    expect(blocked.structuredContent).toMatchObject({ error: { code: 'ssrf_blocked' } })
    const added = await call('events_subscribe', { ...subscription, targetUrl: webhook.target })
    const { signingSecret, id: subscriptionId } = z.object({ signingSecret: z.string().startsWith('whsec_'), id }).parse(added.structuredContent)
    const privateBody = 'The second body must never be included in the webhook.'
    await forwardMail(2, 'Live event notification', privateBody)
    expect(ingressStatuses).toEqual([204, 204, 204])
    const posted = await eventually('real Standard Webhooks POST', () => webhook.deliveries[0])
    const signedHeaders = Object.fromEntries(posted.headers)
    expect(signedHeaders['webhook-id']).toBeTruthy()
    expect(signedHeaders['webhook-timestamp']).toMatch(/^\d{10}$/)
    expect(signedHeaders['webhook-signature']).toMatch(/^v1,/)
    const event = new Webhook(signingSecret).verify(posted.body, signedHeaders)
    const messagesAfterEvent = await json(`/api/v1/messages?inboxId=${inboxId}`, messageList, 200, { headers: machineHeaders })
    const second = identified.extend({ threadId: id }).parse(messagesAfterEvent.items.find(({ subject }) => subject === 'Live event notification'))
    expect(event).toEqual({
      id: signedHeaders['webhook-id'], type: 'message.received', timestamp: expect.any(String), organizationId, inboxId,
      data: { messageId: second.id, threadId: second.threadId, subject: 'Live event notification', from: sender, to: [inboxAddress] },
    })
    expect(posted.body).not.toContain(privateBody)
    await eventually('durable webhook delivery settlement', async () => {
      const route = `/api/v1/organizations/${organizationId}/subscriptions/${subscriptionId}/deliveries`
      const deliverables = z.object({ items: z.array(z.object({ status: z.string() })) })
      const { items } = await json(route, deliverables, 200, { headers: machineHeaders })
      return items.find(({ status }) => status === 'delivered')
    })
    expect(webhook.deliveries).toHaveLength(1)
    expect(mail.messages).toHaveLength(1)

    const resetLink = await action('auth', 'createPasswordResetLink', { userId: session.user.id }, z.url())
    const resetRedirect = await realFetch(resetLink, { redirect: 'manual' })
    expect(resetRedirect.status).toBe(302)
    const resetPage = new URL(resetRedirect.headers.get('location')!)
    expect(resetPage.pathname).toBe('/reset-password')
    const resetHtml = await realFetch(resetPage, { headers: { 'accept-language': 'en' } })
    expect(resetHtml.status).toBe(200)
    expect(await resetHtml.text()).toContain(resources.en.translation.resetPassword.title)
    const newPassword = 'live-e2e-changed-password'
    expect(await publicAction('auth', 'redeemPasswordResetLink', {
      token: resetPage.searchParams.get('token'), newPassword,
    }, z.boolean())).toBe(true)
    const resetLogin = await realFetch(`${origin}/api/auth/sign-in/email`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, password: newPassword }),
    })
    expect(resetLogin.status).toBe(200)
    await resetLogin.body?.cancel()
  } catch (error) {
    failure = error
  } finally {
    const failures: unknown[] = []
    for (const close of cleanup.reverse()) {
      try { await close() } catch (error) { failures.push(error) }
    }
    if (failure || failures.length) {
      const outputs = (await appOutputs)?.join('\n') ?? ''
      if (outputs) console.error(outputs)
      if (failures.length) throw new AggregateError(failure ? [failure, ...failures] : failures, 'Failed to close a live fixture')
      throw failure
    }
  }
}, 210_000)
