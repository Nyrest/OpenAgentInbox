# OpenAgentInbox

Open-source, self-hosted, multi-user, agent-native email platform built with TypeScript, Bun, TanStack Start, Shadcn/ui, Better Auth, PostgreSQL (ParadeDB), RustFS, OpenAPI + Scalar, and Streamable HTTP MCP.

## Highlights

- **Multi-Tenant & Agent-Native:** Organizations, granular inbox permissions, hashed scoped API keys, and OAuth 2.1 with S256 PKCE and interactive consent.
- **Provider-Independent Mail Infrastructure:** Independently configurable inbound (**Cloudflare Email Routing / Workers**, **Resend**, **Amazon SES**, **IMAP** with `IDLE` + polling fallback, **POP3** with `UIDL`) and outbound (**Cloudflare Email Service**, **Resend**, **Amazon SES**, **SMTP** with TLS/STARTTLS) connections with honest capability discovery.
- **Complete Email Engine:** RFC 5322 / MIME parsing and composition, raw `.eml` archival to streaming S3 storage, `Message-ID`/`In-Reply-To`/`References` threading, strict HTML sanitization, inline `cid:` attachments, PDF/DOCX/text extraction, drafts, durable scheduled sends, labels, aliases, allow/block lists, and automation rules (auto-forward, loop-safe auto-reply, filtering).
- **Honest Delivery Analytics:** Separates unique outbound messages, recipients, submission attempts, provider acceptance, confirmed deliveries, bounces, complaints, and inbound volume. Displays `N/A` whenever a provider does not supply final delivery or complaint confirmation.
- **Search & Optional AI Ranking:** Baseline ParadeDB BM25 search with clean PostgreSQL `tsvector` fallback, plus optional admin-configured Embedding and Reranker models for hybrid `enhanced_search` (BM25 + vector + RRF + reranker).
- **Public HTTP API & Streamable HTTP MCP:** Versioned `/api/v1/*` REST API with Zod-generated OpenAPI 3.1 (`/api/openapi.json`) and Scalar docs (`/api/docs`), plus a Streamable HTTP MCP server at `/mcp` with a modular `McpExtensionRegistry`, transactional outbox, `events/list|subscribe|unsubscribe`, and signed Standard Webhooks (metadata-only payloads).
- **Modern Internationalized WebUI:** Shadcn/ui + Tailwind CSS v4, responsive desktop/mobile layout, light/dark/system themes, and full 5-language support (`en`, `zh-CN`, `zh-TW`, `ja`, `es`) with a resumable First-Run Setup Wizard and verified provider setup guides.

## Quick Start (Docker Compose)

1. Copy `.env.example` to `.env` and fill in `BETTER_AUTH_SECRET`, `APP_ENCRYPTION_KEY`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` (at least 12 characters):

   ```bash
   cp .env.example .env
   ```

2. Start the full stack (**ParadeDB**, **RustFS**, **Web**, and **Worker**):

   ```bash
   docker compose up -d --build
   ```

3. Open `http://localhost:3000`, sign in with your initial administrator account, and complete the guided Setup Wizard at `/setup` (any provider settings already supplied via environment variables are auto-detected and locked).

## Local Development

```bash
bun install
bun run typecheck
bun test
bun run i18n:check
bun run skills:check
bun run build
```

Run web and worker in development (requires `DATABASE_URL`, `S3_*`, `BETTER_AUTH_SECRET`, and `APP_ENCRYPTION_KEY` in `.env`):

```bash
bun run dev
```

## Documentation

- [Architecture Blueprint](docs/architecture.md)
- [Provider Capabilities & Limitations](docs/provider-capabilities.md)
- [Self-Hosting & Infrastructure Guide](docs/self-hosting.md)
- [Cloudflare Email Worker](integrations/cloudflare-email-worker/README.md)
- [Amazon SES inbound CloudFormation stack](integrations/aws-ses-inbound/README.md)
- [Development Agent Skills (TanStack Intent)](skills/)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FNyrest%2FOpenAgentInbox%2Ftree%2Fmaster%2Fintegrations%2Fcloudflare-email-worker)
