# OpenAgentInbox — Step 0 Architecture Blueprint

OpenAgentInbox is an open-source, self-hosted, multi-user, agent-native email platform built as a **Bun TypeScript modular monolith** with clear package boundaries, PostgreSQL/ParadeDB persistence, RustFS S3-compatible streaming attachment storage, Better Auth multi-tenancy, a shared application service layer, a documented `/api/v1` HTTP API (OpenAPI + Scalar), and a Streamable HTTP MCP server (`/mcp`).

## 1. Monorepo Package Architecture

| Package / App | Responsibility | Key Dependencies |
| --- | --- | --- |
| `packages/shared` | Shared Zod schemas, API/MCP DTOs, error hierarchy (`AppError`), RBAC roles/scopes, SSRF/DNS-rebinding guards, untrusted email content delimiters | `zod` |
| `packages/db` | Drizzle ORM PostgreSQL schema (all 5 stages), SQL migrations + PGlite/Postgres runner, AES-256-GCM credential encryption, ParadeDB BM25 + `tsvector` fallback, initial admin bootstrap | `drizzle-orm`, `pg`, `@electric-sql/pglite` (test) |
| `packages/storage` | Streaming S3-compatible object storage (`S3_*` env-only, RustFS default) without full-file memory buffering + `MemoryStreamingStorage` for tests | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` |
| `packages/mail-engine` | RFC 5322 / MIME parser & composer, raw `.eml` preservation, `Message-ID`/`In-Reply-To`/`References` threading, HTML sanitization with safe `cid:` rewriting, PDF/DOCX/text extraction | `postal-mime` / `mailparser`, `nodemailer`, `sanitize-html`, `pdf-parse` / `unpdf`, `mammoth` |
| `packages/providers` | Separate `InboundProvider` & `OutboundProvider` interfaces, capability discovery, SMTP, IMAP (IDLE + polling fallback), POP3 (`UIDL`), Cloudflare Email Routing + Email Service, Amazon SES, Resend, `CloudflareDnsService` | `nodemailer`, `imapflow`, `@aws-sdk/client-sesv2`, `resend`, `standardwebhooks` |
| `packages/core` | Shared application service layer (`ConfigService`, `AuthzService`, `OrganizationService`, `DomainService`, `ProviderService`, `InboxService`, `MessageService`, `DraftService`, `ScheduleService`, `AttachmentService`, `SearchService`, `MetricsService`, `EventService`) | Workspace packages |
| `packages/i18n` | SSR-safe `i18next` + `react-i18next` setup, locale detection & formatters, typed resources for `en`, `zh-CN`, `zh-TW`, `ja`, `es` | `i18next`, `react-i18next` |
| `packages/api-mcp` | Versioned `/api/v1/*` REST API, OpenAPI 3.1 + Scalar docs (`/api/docs`, `/api/openapi.json`), `/mcp` stateless Streamable HTTP server and `McpExtensionRegistry` | `@modelcontextprotocol/sdk`, `@asteasolutions/zod-to-openapi`, pinned Scalar browser module |
| `apps/worker` | Durable Postgres `FOR UPDATE SKIP LOCKED` background worker: scheduled sends, IMAP/POP3 polling, attachment extraction, AI embedding indexing, Standard Webhooks outbox delivery, metrics reconciliation | Workspace packages |
| `apps/web` | TanStack Start full-stack web app (Router, Query, Virtual, Pacer, Hotkeys, Form, Intent), Better Auth (`/api/auth/*`), TanStack Start Server Functions (`src/server/*`), Shadcn/ui + Tailwind CSS v4 UI | `@tanstack/react-start`, `better-auth`, `@better-auth/oauth-provider`, `@better-auth/i18n`, `recharts` |

## 2. Database Schema Overview (`packages/db`)

1. **Identity & Multi-Tenancy (Better Auth + Plugins):**
   - `user` (includes `locale`, `theme`, `timezone`, `role`), `session`, `account`, `verification`, `organization`, `member`, `invitation`, `apikey` (hashed, org/inbox scoped), `oauthApplication`, `oauthAccessToken`, `oauthConsent`, `twoFactor`, `passkey`.
2. **Platform Configuration & Infrastructure:**
   - `platform_settings` (AES-256-GCM encrypted WebUI settings; env vars always override & lock fields; `DATABASE_URL` and `S3_*` are never persisted or exposed).
   - `setup_state` (wizard progress, skipped/completed steps).
3. **Mail Providers & Custom Domains:**
   - `provider_connections` (separate inbound/outbound kind, driver type, encrypted credentials JSON, capabilities cache, health status).
   - `domains` (org-scoped custom domains, DNS verification status, Cloudflare zone ID, MX/SPF/DKIM/DMARC records), `domain_dns_records`.
4. **Inboxes, Access Controls & Automation:**
   - `inboxes` (org-scoped email address, display name, signature, default inbound/outbound provider connections, active flags), `inbox_members` (granular per-inbox RBAC), `inbox_aliases`, `inbox_access_rules` (allow/block lists for send/receive/reply), `inbox_automation_rules` (auto-forward, auto-reply, label/filter rules).
5. **Email Engine:**
   - `threads` (org/inbox scoped, normalized subject, last message timestamp, participants summary).
   - `messages` (raw `.eml` storage key, `Message-ID`, `In-Reply-To`, `References`, headers JSONB, sanitized HTML + plain text, direction, status, `tsvector` generated/maintained column).
   - `message_recipients` (`to`, `cc`, `bcc`), `attachments` (streaming storage key, MIME type, size, `contentId` for inline `cid:`, extracted text + extraction status), `labels`, `message_labels`.
   - `drafts`, `scheduled_messages` (idempotency key, scheduled timestamp, status, job reference).
6. **Delivery Tracking, Deduplication & Sync:**
   - `outbound_attempts` (idempotency key, message ID, provider connection ID, provider message ID, acceptance status).
   - `delivery_events` (recipient email, canonical status `accepted|delivered|bounced|complained|deferred|failed|unknown`, provider event type/id, raw payload, timestamp).
   - `inbound_dedup` (unique `(inbox_id, provider_message_key)`), `sync_cursors` (IMAP UIDVALIDITY/last UID, POP3 UIDL set).
7. **Search & AI Indexing:**
   - `message_search_documents` (tenant-linked mail text projection, stored `tsvector`, optional BM25 index).
   - `message_embeddings` (stored arrays, generated `pgvector` column when enabled, model and source revision, chunk index).
   - `ai_provider_configs` (admin-configured embedding & reranker endpoints/models, encrypted API keys).
8. **Events, Webhooks & Durable Jobs:**
   - `outbox_events` (transactional outbox populated in the same DB transaction as state changes).
   - `event_subscriptions` (org/inbox filters, event types, target URL, encrypted signing secret, expiration, active/revoked status).
   - `webhook_deliveries` (Standard Webhooks ID, attempt count, next retry timestamp, response status, error).
   - `background_jobs` (Postgres `FOR UPDATE SKIP LOCKED` durable job queue with `job_type`, `payload`, `run_at`, `attempts`, `max_attempts`, `locked_at`, `locked_by`, `last_error`).
9. **Public API replay.** `api_idempotency` stores expiring mutation receipts scoped by credential, method, and resource.

## 3. Architectural Decisions & Trade-Offs

- **Shared Service Layer:** WebUI Server Functions (`apps/web/src/server/*`), `/api/v1/*`, and `/mcp` all call `packages/core` with an explicit `ActorContext` (Better Auth session, scoped API key, or OAuth 2.1 access token). Authorization is never bypassed.
- **Postgres `FOR UPDATE SKIP LOCKED` Queue vs Redis:** Using PostgreSQL directly for durable `background_jobs` and `outbox_events` removes Redis as a required infrastructure dependency in the default Docker Compose stack (`db` + `rustfs` + `web` + `worker`) while preserving transactional outbox guarantees. Trade-off: extremely high-throughput deployments (>10k jobs/sec) would later benefit from an external broker adapter.
- **Search ranking.** Migrations attempt `CREATE EXTENSION IF NOT EXISTS pg_search` and `vector`. `SearchService` uses BM25 (`@@@` and `pdb.score`) when the ParadeDB index is available and `tsvector` with `ts_rank_cd` otherwise. Enhanced search combines lexical and vector ranks with RRF and an optional reranker. Vector ranking uses pgvector cosine similarity when available and exact cosine similarity over stored arrays otherwise.
- **Honest Delivery Statuses:** SMTP only proves provider/server acceptance (`accepted`), never final recipient delivery (`delivered`). Metrics strictly separate provider acceptance from final delivery and display `N/A` (`null` in API) when a provider cannot verify delivery or complaints.
- **Safe DNS Automation:** `CloudflareDnsService` always computes a DNS diff preview first and refuses to modify existing `MX` or `SPF` (`v=spf1`) TXT records unless the caller passes an explicit confirmation token matching the previewed diff.
- **Env-Only Infrastructure Precedence:** `DATABASE_URL` and `S3_*` are strictly environment-only and never exposed or editable in the WebUI. For mail and AI providers, environment variables override and lock matching WebUI fields.

## 4. Verified Official Vendor URLs & Endpoints

- Cloudflare Email Routing and Email Sending are under **Compute → Email Service**. The REST adapter uses `POST /client/v4/accounts/{account_id}/email/sending/send` and `/send_raw`. SMTP uses `smtp.mx.cloudflare.net:465`, implicit TLS, username `api_token`, and an Email Sending write token. [Dashboard](https://dash.cloudflare.com/), [Routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/), [Sending setup](https://developers.cloudflare.com/email-service/get-started/send-emails/), [Email Sending API](https://developers.cloudflare.com/api/resources/email_sending/)
- Resend submits through `POST https://api.resend.com/emails` and retrieves received messages with `GET /emails/receiving/{id}`. Its webhook signatures use the original request bytes and Svix headers. [Emails dashboard](https://resend.com/emails), [Webhooks](https://resend.com/webhooks), [API keys](https://resend.com/api-keys), [Domains](https://resend.com/domains), [Receiving API](https://resend.com/docs/api-reference/emails/retrieve-received-email), [Webhook verification](https://resend.com/changelog/managing-webhooks-via-api#verify-webhook-requests)
- Amazon SES outbound uses SES v2 `SendEmail`. For inbound, configure the S3 action with an SNS notification or use a standalone SNS receipt action with inline MIME. The application verifies the SNS envelope before handling receipts, delivery events, or subscriptions. [SES console](https://console.aws.amazon.com/ses/), [SES v2 SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html), [S3 receipt action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html), [SNS receipt action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-sns.html), [SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)
