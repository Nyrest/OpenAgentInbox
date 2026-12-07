<div align="center">
  <h1>📬 OpenAgentInbox</h1>
  <p>Self-hosted email inboxes for people and AI agents.</p>
</div>

OpenAgentInbox gives your team and your agents real email addresses on your own domains. Connect the mail services you already use, read and send from a clean web inbox, and let agents work with the same mailboxes through a REST API or an MCP server.

<p align="center">
  <a href="#-features">Features</a> · <a href="#-supported-providers">Providers</a> · <a href="#-quick-start">Quick start</a> · <a href="#-connect-your-agents">Agents</a> · <a href="#%EF%B8%8F-configuration">Configuration</a> · <a href="#%EF%B8%8F-development">Development</a>
</p>

## ✨ Features

- 📥 **One inbox for everything.** Create as many inboxes as you need and read them all in a unified view, with threads, labels, attachments, drafts and scheduled sending.
- 🔌 **Bring your own mail service.** Choose separate receiving and sending providers for each domain using Cloudflare, Resend or Amazon SES.
- 🌐 **Custom domains.** Add your domains and follow guided DNS steps. Cloudflare domains can be set up in one click, and nothing changes until you confirm the preview.
- 🤖 **Built for agents.** Every inbox is available through a REST API and an MCP server, with scoped API keys or OAuth sign-in.
- 🔔 **Events and webhooks.** Get notified when mail arrives or delivery status changes, through MCP subscriptions or signed webhooks.
- 🔎 **Fast search, smarter with AI.** Full-text search works out of the box. Add an embedding model, and optionally a reranker, for semantic search.
- 📊 **Delivery analytics you can trust.** Track sent, delivered, bounced and complained mail per inbox, domain and provider. When a provider can't confirm delivery, you see `N/A`, never a guess.
- ⚙️ **Automation.** Aliases, auto-forwarding, auto-replies, filtering rules and allow/block lists.
- 👥 **Teams and permissions.** Organizations, roles and inbox-level access control, with optional two-factor sign-in and passkeys.
- 🛡️ **Safe by default.** Credentials are encrypted at rest, HTML mail is sanitized, and original messages are kept intact.
- 🌍 **Your language, your theme.** English, 简体中文, 繁體中文, 日本語 and Español, in light or dark mode, on desktop and mobile.

## 🔌 Supported providers

| Provider | Receive | Send | Delivery tracking |
| :--- | :---: | :---: | :--- |
| **Cloudflare** (Email Routing / Email Service) | ✅ | ✅ | Immediate delivery and bounce evidence from the REST response |
| **Resend** | ✅ | ✅ | Delivery, bounce and complaint webhooks |
| **Amazon SES** | ✅ | ✅ | Delivery, bounce and complaint notifications through SNS |

Each provider has one webhook URL, `/webhooks/providers/<providerId>`, for all the domains it serves. [Provider capabilities](docs/provider-capabilities.md)

## 🚀 Quick start

You need **Docker with the Compose and Buildx plugins** and **Git**. The image builds with [BuildKit](https://docs.docker.com/build/buildkit/).

### 1. Download and configure

```bash
git clone https://github.com/Nyrest/OpenAgentInbox.git
cd OpenAgentInbox
cp .env.example .env
```

Edit `.env` and replace every placeholder:

| Variable | What to enter |
| --- | --- |
| `POSTGRES_PASSWORD` | A random password. Use the same value inside `DATABASE_URL`. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Random credentials for the bundled attachment storage. |
| `BETTER_AUTH_SECRET` | A random secret for sign-in sessions. |
| `APP_ENCRYPTION_KEY` | A different random secret that encrypts saved credentials. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Your administrator account. The password needs at least 12 characters. |

Generate each random value with `openssl rand -hex 32`. Back up `APP_ENCRYPTION_KEY` and never change it, or saved credentials can no longer be read.

### 2. Start the stack

```bash
docker compose up -d --build --wait --wait-timeout 180
docker compose ps -a
```

Open [http://localhost:3000](http://localhost:3000) and sign in with your administrator account. For a remote server, use an SSH tunnel or configure a TLS reverse proxy. See the [self-hosting guide](docs/self-hosting.md) for both options and startup troubleshooting.

### 3. Finish setup in the app

The **Setup Guide** walks you through the rest:

1. Configure and test your mail providers.
2. Add your domain, choose its receiving and sending providers, and verify ownership using DNS.
3. Create an inbox on the verified domain and send a test email.

Anything you already set in `.env` is detected and skipped. You can reopen the guide any time from **Settings**.

## 🤖 Connect your agents

Create an API key under **API & MCP**, choosing which inboxes and actions it may use. The full key is shown only once.

**MCP:** point any Streamable HTTP MCP client at `https://<your-host>/mcp`. Clients that support OAuth only need the URL; others can send the key as `Authorization: Bearer <key>`.

**REST API:**

```bash
curl -H "Authorization: Bearer $API_KEY" https://<your-host>/api/v1/inboxes
```

Interactive API docs are served at `/api/docs`, and the OpenAPI spec at `/api/openapi.json`.

## ⚙️ Configuration

The database and attachment storage are configured only through `.env`. Mail providers, domains, AI search and everything else are managed in the app.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BETTER_AUTH_URL` | `http://localhost:3000` | Public address of your instance. Use your HTTPS address in production. |
| `WEB_BIND_ADDRESS`, `WEB_PORT` | `127.0.0.1`, `3000` | Where the web app listens. |
| `AUTH_ALLOW_SIGNUP` | `false` | Let anyone create an account. Invited users can always join. |
| `AUTH_ENABLE_TWO_FACTOR` | `false` | Enable two-factor sign-in. |
| `AUTH_ENABLE_PASSKEY` | `false` | Enable passkeys. Requires HTTPS on public deployments. |
| `AUTH_MAIL_FROM` | — | Invitation and authentication sender authorized by the platform setup provider. |
| `MAIL_PROVIDER` | — | Select `cloudflare`, `resend`, or `ses` for environment-configured setup. |
| `PUBLIC_URL` | — | Overrides the external origin used for provider webhooks. |
| `AUTH_TRUSTED_PROXY_CIDRS` | — | Your reverse proxy addresses, so client IPs are read correctly. |

Provider and AI search settings can also be supplied in `.env` (see [`.env.example`](.env.example)). Values set this way take priority and appear locked in the app.

For external PostgreSQL or S3 storage, reverse proxies, backups and upgrades, see the [self-hosting guide](docs/self-hosting.md).

## 🛠️ Development

<details>
<summary>Run and check the project locally</summary>

Requires **Bun 1.4+**, plus a PostgreSQL database and S3-compatible storage reachable from your machine. Set `DATABASE_URL`, `S3_*`, `BETTER_AUTH_SECRET` and `APP_ENCRYPTION_KEY` in `.env`, then:

```bash
bun install
bun run dev
```

Before submitting a change:

```bash
bun run typecheck
bun test
bun run i18n:check
bun run skills:check
bun run build
```

See the [architecture overview](docs/architecture.md) for how the project is organized.

</details>
