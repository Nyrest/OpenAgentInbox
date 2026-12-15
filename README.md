<div align="center">
  <h1>📬 OpenAgentInbox</h1>
  <p>Self-hosted email inboxes for people and AI agents.</p>
</div>

OpenAgentInbox gives your team and your agents real email addresses on your own domains. Connect the mail services you already use, read and send from a clean web inbox, and let agents work with the same mailboxes through a REST API or an MCP server.

<p align="center">
  <a href="#-features">Features</a> · <a href="#-supported-providers">Providers</a> · <a href="#quick-start">Quick start</a> · <a href="#-connect-your-agents">Agents</a> · <a href="#develop-locally">Development</a>
</p>

## ✨ Features

- 📥 **One inbox for everything.** Create as many inboxes as you need and read them all in a unified view, with threads, labels, attachments, drafts and scheduled sending.
- 🔌 **Bring your own mail service.** Choose one Cloudflare, Resend or Amazon SES connection per domain. Reuse the same connection across multiple domains.
- 🌐 **Custom domains.** Add your domains and follow guided DNS steps. Cloudflare DNS setup asks you to confirm changes to existing MX and SPF records.
- 🤖 **Built for agents.** Every inbox is available through a REST API and an MCP server, with scoped API keys or OAuth sign-in.
- 🔔 **Events and webhooks.** Get notified when mail arrives or delivery status changes, through MCP subscriptions or signed webhooks.
- 🔎 **Fast search, smarter with AI.** Full-text search works out of the box. Add an embedding model, and optionally a reranker, for semantic search.
- 📊 **Delivery analytics you can trust.** Track sent, delivered, bounced and complained mail per inbox, domain and provider. When a provider can't confirm delivery, you see `N/A`, never a guess.
- ⚙️ **Automation.** Aliases, auto-forwarding, auto-replies, filtering rules and allow/block lists.
- 👥 **Teams and permissions.** Organizations, roles and inbox-level access control, with optional two-factor sign-in and passkeys.
- 🛡️ **Mail and credential protection.** Credentials are encrypted at rest, HTML mail is sanitized, and original MIME is preserved when the provider supplies it.
- 🌍 **Your language, your theme.** English, 简体中文, 繁體中文, 日本語 and Español, in light or dark mode, on desktop and mobile.

## 🔌 Supported providers

| Provider | Receive | Send | Delivery tracking |
| :--- | :---: | :---: | :--- |
| **Cloudflare** (Email Routing / Email Service) | ✅ | ✅ | Immediate delivery and bounce evidence from the REST response |
| **Resend** | ✅ | ✅ | Delivery, bounce and complaint webhooks |
| **Amazon SES** | ✅ | ✅ | Delivery, bounce and complaint notifications through SNS |

Each provider has one webhook URL, `/webhooks/providers/<providerId>`, for all the domains it serves. [Provider capabilities](docs/provider-capabilities.md)

## Quick start

Install Docker with Compose and put [compose.yaml](compose.yaml) and [.env.example](.env.example) in the same directory. This version requires a fresh database.

1. Copy the environment template with `cp .env.example .env`.
2. In `.env`, use `openssl rand -hex 32` separately for `BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Set `BETTER_AUTH_URL` to the origin you open in your browser. The template uses `http://localhost:3000`.
3. Run `docker compose up -d`.

Open the setup link from `docker compose logs app` to create the first administrator. The setup guide helps you connect a mail provider, verify a domain, and create an inbox.

## Use your own S3

Download [compose.external-s3.yaml](compose.external-s3.yaml) alongside `.env`. Set the endpoint, bucket, and storage credentials, then run `docker compose -f compose.external-s3.yaml up -d`. See the [storage settings and permissions](docs/self-hosting.md#use-your-own-s3).

## Run workers separately or scale

The app runs the web server and worker together by default. To split them, download [compose.workers.yaml](compose.workers.yaml) and run `docker compose -f compose.yaml -f compose.workers.yaml up -d --scale worker=3`. For external S3, substitute `compose.external-s3.yaml` for `compose.yaml`.

See the [self-hosting guide](docs/self-hosting.md) for HTTPS, external PostgreSQL, backups, and upgrades.

## 🤖 Connect your agents

Create an API key under **API & MCP**, choosing which inboxes and actions it may use. The full key is shown only once.

**MCP** uses Streamable HTTP at `https://<your-host>/mcp`. Send an API key as `Authorization: Bearer <key>` or [register an OAuth client](docs/self-hosting.md#api-and-mcp-access).

**REST API:**

```bash
curl -H "Authorization: Bearer $API_KEY" https://<your-host>/api/v1/inboxes
```

Interactive API docs are served at `/api/docs`, and the OpenAPI spec at `/api/openapi.json`.

## Develop locally

Use the Bun version in [package.json](package.json) and a PostgreSQL database and S3-compatible storage reachable from your machine. Set `DATABASE_URL`, the required `S3_*` settings, `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL` in `.env`. Start the web server and worker with:

```bash
bun install --frozen-lockfile
bun run dev
```

Run the CI checks before submitting a change:

```bash
bun run typecheck
bun test
bun run i18n:check
```

To build the container from a checkout, run `docker compose up -d --build`. See the [architecture overview](docs/architecture.md) for the project structure.
