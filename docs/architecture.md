# OpenAgentInbox — Step 0 Architecture Blueprint

OpenAgentInbox is an open-source, self-hosted, multi-user, agent-native email platform built as a **Bun TypeScript modular monolith** with clear package boundaries, PostgreSQL/ParadeDB persistence, RustFS S3-compatible streaming attachment storage, Better Auth multi-tenancy, a shared application service layer, a documented `/api/v1` HTTP API (OpenAPI + Scalar), and a Streamable HTTP MCP server (`/mcp`).

## 1. Monorepo Package Architecture

| Package / App | Responsibility | Key Dependencies |
| --- | --- | --- |
| `packages/shared` | Shared Zod schemas, API/MCP DTOs, error hierarchy (`AppError`), RBAC roles/scopes, SSRF/DNS-rebinding guards, untrusted email content delimiters | `zod` |
| `packages/db` | Drizzle ORM PostgreSQL schema (all 5 stages), SQL migrations + PGlite/Postgres runner, AES-256-GCM credential encryption, ParadeDB BM25 + `tsvector` fallback, initial admin bootstrap | `drizzle-orm`, `pg`, `@electric-sql/pglite` (test) |
| `packages/storage` | Streaming S3-compatible object storage (`S3_*` env-only, RustFS default) without full-file memory buffering + `MemoryStreamingStorage` for tests | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` |
| `packages/mail-engine` | RFC 5322 / MIME parser & composer, raw `.eml` preservation, `Message-ID`/`In-Reply-To`/`References` threading, HTML sanitization with safe `cid:` rewriting, PDF/DOCX/text extraction | `postal-mime` / `mailparser`, `nodemailer`, `sanitize-html`, `pdf-parse` / `unpdf`, `mammoth` |
| `packages/providers` | Separate `InboundProvider` and `OutboundProvider` adapters for Cloudflare, Resend and Amazon SES. Capability discovery, webhook verification and Cloudflare DNS automation. | `nodemailer`, `@aws-sdk/client-sesv2`, `@aws-sdk/client-sns`, `standardwebhooks` |
| `packages/core` | Shared application service layer (`ConfigService`, `AuthzService`, `OrganizationService`, `DomainService`, `ProviderService`, `InboxService`, `MessageService`, `DraftService`, `ScheduleService`, `AttachmentService`, `SearchService`, `MetricsService`, `EventService`) | Workspace packages |
| `packages/i18n` | SSR-safe `i18next` setup, locale detection & formatters, typed resources for `en`, `zh-CN`, `zh-TW`, `ja`, `es` | `i18next` |
| `packages/api-mcp` | Versioned `/api/v1/*` REST API, OpenAPI 3.1 + Scalar docs (`/api/docs`, `/api/openapi.json`), `/mcp` stateless Streamable HTTP server and `McpExtensionRegistry` | `@modelcontextprotocol/sdk`, `@asteasolutions/zod-to-openapi`, pinned Scalar browser module |
| `apps/web/src/worker` | Durable Postgres `FOR UPDATE SKIP LOCKED` worker for scheduled sends, attachment extraction, vector indexing, Standard Webhooks delivery and recurring maintenance | Workspace packages |
| `apps/web` | TanStack Start full-stack web app (Router, Query, Virtual, Pacer, Hotkeys, Form, Intent), Better Auth (`/api/auth/*`), TanStack Start Server Functions (`src/server/*`), Shadcn/ui + Tailwind CSS v4 UI | `@tanstack/react-start`, `better-auth`, `@better-auth/oauth-provider`, `@better-auth/i18n`, `recharts` |

## 2. Database Schema Overview (`packages/db`)

1. **Identity & Multi-Tenancy (Better Auth + Plugins):**
   - `user` (includes `locale`, `theme`, `timezone`, `role`), `session`, `account`, `verification`, `organization`, `member`, `invitation`, `apikey` (hashed, org/inbox scoped), `oauthClient` (`oauth_client`), `oauthAccessToken`, `oauthConsent`, `twoFactor`, `passkey`.
2. **Platform Configuration & Infrastructure:**
   - `platform_settings` (WebUI-managed system settings, the encryption canary, and hashed initial setup tokens). Database and attachment storage settings are supplied through the process environment.
   - `setup_state` (wizard progress, skipped/completed steps).
3. **Mail Providers & Custom Domains:**
   - `provider_connections` (one driver and encrypted credential set, capability cache, health and archive status).
   - `domains` (DNS verification, Cloudflare zone ID and one service selection projected onto the existing organization-scoped routing columns), `domain_dns_records`. Verified names are unique across workspaces.
4. **Inboxes, Access Controls & Automation:**
   - `inboxes` and `inbox_aliases` store full addresses on verified domains with globally unique mail addresses. Each domain can have one catch-all inbox. `inbox_members` grants inbox-level access. `inbox_access_rules` control access before ordered workspace `automations` run on incoming mail. Each match records its revision and action results in `automation_runs`.
5. **Email Engine:**
   - `threads` (org/inbox scoped, normalized subject, last message timestamp, participants summary).
   - `messages` (raw `.eml` storage key, `Message-ID`, `In-Reply-To`, `References`, headers JSONB, sanitized HTML + plain text, direction, status, `tsvector` generated/maintained column).
   - `message_recipients` (`to`, `cc`, `bcc`), `attachments` (streaming storage key, MIME type, size, `contentId` for inline `cid:`, extracted text + extraction status), `labels`, `message_labels`.
   - `drafts`, `scheduled_messages` (idempotency key, scheduled timestamp, status, job reference).
6. **Delivery Tracking and Deduplication**
   - `outbound_attempts` (idempotency key, message ID, provider connection ID, provider message ID, acceptance status).
   - `delivery_events` (recipient email, canonical status `accepted|delivered|bounced|complained|deferred|failed|unknown`, provider event type/id, raw payload, timestamp).
   - `inbound_dedup` (unique `(inbox_id, provider_message_key)`). Provider archive preserves outbound attempts and delivery events.
7. **Search & AI Indexing:**
   - `message_search_documents` (tenant-linked mail text projection, stored `tsvector`, optional BM25 index).
   - `message_embeddings` (stored arrays, generated `pgvector` column when enabled, model and source revision, chunk index).
   - `ai_provider_configs` (admin-configured embedding & reranker endpoints/models, encrypted API keys).
8. **Events, Webhooks & Durable Jobs:**
   - `outbox_events` (transactional outbox populated in the same DB transaction as state changes) and `event_positions` (per-organization cursor and retention boundary).
   - `mcp_event_subscriptions` and `mcp_event_streams` (principal-scoped callbacks, retry positions and cancellable POST stream leases). See [MCP Events](mcp-events.md).
   - `event_subscriptions` (org/inbox filters, event types, target URL, encrypted signing secret, expiration, active/revoked status).
   - `webhook_deliveries` (Standard Webhooks ID, attempt count, next retry timestamp, response status, error).
   - `background_jobs` (Postgres `FOR UPDATE SKIP LOCKED` durable job queue with `job_type`, `payload`, `run_at`, `attempts`, `max_attempts`, `locked_at`, `locked_by`, `last_error`).
9. **Public API replay.** `api_idempotency` stores expiring mutation receipts scoped by credential, method, and resource.
10. **In-app notifications.** `notifications` stores per-user notifications with read timestamps.

## 3. Architectural Decisions & Trade-Offs

- **Shared Service Layer:** WebUI Server Functions (`apps/web/src/server/*`), `/api/v1/*`, and `/mcp` all call `packages/core` with an explicit `ActorContext` (Better Auth session, scoped API key, or OAuth 2.1 access token). Authorization is never bypassed.
- **Postgres `FOR UPDATE SKIP LOCKED` Queue vs Redis:** Using PostgreSQL directly for durable `background_jobs` and `outbox_events` removes Redis as a required infrastructure dependency in the default Docker Compose stack (`db` + `rustfs` + `app`) while preserving transactional outbox guarantees. Trade-off: extremely high-throughput deployments (>10k jobs/sec) would later benefit from an external broker adapter.
- **Search ranking.** Migrations attempt `CREATE EXTENSION IF NOT EXISTS pg_search` and `vector`. `SearchService` uses BM25 (`@@@` and `pdb.score`) when the ParadeDB index is available and `tsvector` with `ts_rank_cd` otherwise. Enhanced search combines lexical and vector ranks with RRF and an optional reranker. Vector ranking uses pgvector cosine similarity when available and exact cosine similarity over stored arrays otherwise.
- **Mail routing.** The chain is `Provider ← Domain ← Inbox ← Alias`. Inbound POSTs to `/webhooks/providers/<providerId>` route only to verified domains linked to that service in its workspace. The send worker resolves the inbox's domain provider when it submits a message.
- **Outbound streaming.** The worker passes object sizes and reopenable streams to the adapter. Only raw sends look up missing MIME sizes in storage. Resend and Cloudflare encode attachments as base64 in one pass. Cloudflare SMTP streams MIME directly. Cloudflare `send_raw` reads MIME twice to measure JSON escaping, and SES reads binary fields twice to sign the exact request bytes. Both compare source digests before releasing the final JSON bytes. An early response stops storage reads while the response remains subject to the 60-second idle timeout and 15-minute ceiling.
- **Submission retries.** Before the adapter releases the JSON suffix or allows SMTP to terminate DATA, a disconnect, inconclusive response, read failure or content mismatch permits a retry. Missing objects fail permanently. A definitive provider rejection takes precedence over a concurrent read failure. A premature success reply or a lost response after handover leaves Cloudflare and SES outcomes unknown and prevents automatic resubmission. Resend retries retain the original idempotency key and provider configuration guard, including across later storage failures.
- **Delivery evidence.** Metrics track provider acceptance and recipient delivery independently and use `N/A` (`null` in the API) when the provider cannot verify delivery or complaints.
- **Safe DNS Automation:** Cloudflare mail setup delegates record creation to Email Routing and Email Sending after confirmation. For other mail providers, `CloudflareDnsService` computes a DNS diff preview first and refuses to modify existing `MX` or `SPF` (`v=spf1`) TXT records unless the caller passes an explicit confirmation token matching the previewed diff.
- **Configuration.** The process environment supplies `DATABASE_URL`, `S3_*`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, and `PORT`. Administrators manage mail providers, AI models, sign-up policy, and the webhook public URL in the WebUI. Credential encryption uses AES-256-GCM with a key derived from `BETTER_AUTH_SECRET` via HKDF. Startup checks the database's encryption canary against that secret.
- **Deployment.** One image runs `bun apps/web/src/main.ts [all|web|worker]`. The default `all` mode starts the web server and worker together. The Compose worker override runs web and worker containers from the same image. Each process initializes its infrastructure, runs migrations, and checks bucket access on startup. The web process issues the one-time admin setup link. `/api/health` reports worker heartbeat status alongside database and storage readiness. Rate limits are stored in PostgreSQL, and MCP requests are stateless. [Self-hosting guide](self-hosting.md)
- **Account notifications.** Organization managers share invitation links, and existing invitees receive an in-app notification. Platform administrators generate password reset links. These flows require no system sender.

## 4. Verified Official Vendor URLs & Endpoints

- Cloudflare Email Routing and Email Sending are under **Compute → Email Service**. The REST adapter uses `POST /client/v4/accounts/{account_id}/email/sending/send` and `/send_raw`. [Dashboard](https://dash.cloudflare.com/), [Routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/), [Sending setup](https://developers.cloudflare.com/email-service/get-started/send-emails/), [Email Sending API](https://developers.cloudflare.com/api/resources/email_sending/)
- Resend submits through `POST https://api.resend.com/emails` and retrieves received messages with `GET /emails/receiving/{id}`. Its webhook signatures use the original request bytes and Svix headers. [Emails dashboard](https://resend.com/emails), [Webhooks](https://resend.com/webhooks), [API keys](https://resend.com/api-keys), [Domains](https://resend.com/domains), [Receiving API](https://resend.com/docs/api-reference/emails/retrieve-received-email), [Webhook verification](https://resend.com/changelog/managing-webhooks-via-api#verify-webhook-requests)
- Amazon SES outbound uses SES v2 `SendEmail`. For inbound, configure the S3 action with an SNS notification or use a standalone SNS receipt action with inline MIME. The application verifies the SNS envelope before handling receipts, delivery events, or subscriptions. [SES console](https://console.aws.amazon.com/ses/), [SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html), [S3 receipt action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html), [SNS receipt action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-sns.html), [SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)
