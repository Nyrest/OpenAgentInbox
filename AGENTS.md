# OpenAgentInbox — Open-Source Agent-Native Email Platform

You are a principal software architect and senior full-stack engineer. Design and build **OpenAgentInbox**, an open-source, self-hosted, multi-user email platform inspired by AgentMail.

The goal is to provide programmable, agent-first email inboxes for both humans and AI agents, built on provider-independent mail infrastructure, a documented public HTTP API, and a Streamable HTTP MCP server.

## 1. Technology Stack & Defaults

- **Runtime & Monorepo:** TypeScript, Bun workspace.
- **Full-Stack Web:** TanStack Start (create with CLI scaffold), TanStack Router, TanStack Query, TanStack Virtual, TanStack Pacer, TanStack Hotkeys, TanStack Form, TanStack Intent.
- **Authentication:** Better Auth (`organization`, `apiKey`, and `oauthProvider` plugins), plus `lastLoginMethod`, `i18n`, optional 2FA and passkeys.
- **Database & ORM:** PostgreSQL with Drizzle ORM (target PostgreSQL directly rather than adding speculative multi-dialect abstractions).
- **Validation & API Schemas:** Zod (shared across domain services, HTTP API schemas, OpenAPI generation, and MCP tools).
- **Internationalization:** Use a maintained i18n solution compatible with TanStack Start and SSR, such as i18next and react-i18next.
- **MCP:** Official `@modelcontextprotocol/sdk` using Streamable HTTP transport at `/mcp`.
- **Dev Agent Skills:** TanStack Intent for development-time Agent Skills.
- **Default Docker Compose Stack:** ParadeDB (PostgreSQL with BM25 and pgvector) and RustFS (S3-compatible object storage).
- **Third-Party Libraries:** Prefer actively maintained libraries over reinventing protocols (MIME parsing/composition, PDF/DOCX extraction, HTML sanitization, Standard Webhooks).

## 2. Architecture, Security & Engineering Standards

- **Monorepo:** Maintain clear package boundaries.
- **Modular Monolith:** Separate UI, API/MCP transport, application services, domain logic, authentication, and infrastructure adapters.
- **Shared Service Layer:** WebUI Server Functions, public HTTP API, and MCP must call the same application service layer, never bypassing authorization.
- **Provider Isolation:** Provider adapters must not leak vendor-specific behavior into domain services. Normalize capabilities and delivery statuses honestly.
- **Reliability:** Use durable background workers for scheduled sending, attachment extraction, embedding indexing, and webhook delivery. Enforce transactions, retries, idempotency, and structured logging.
- **Multi-Tenant Security:** Enforce strict isolation across users, organizations, and inboxes on every query and mutation.
- **Credential Security:** Encrypt WebUI-managed credentials at rest; never expose secrets in frontend responses or logs. Hash API keys rather than storing recoverable plaintext.
- **Agent Safety:** Treat email bodies and attachments as untrusted input. Sanitize HTML and clearly delimit untrusted content returned to AI agents.
- **Network Security:** Protect against SSRF, DNS rebinding, webhook forgery, replay attacks, and malicious email content.
- **Engineering Principles:** Think before coding, keep solutions simple, prefer explicit and readable code, avoid premature abstractions, minimize dependencies, and verify actual behavior with automated tests.
- **Deployment & DX:** Provide production-ready Docker Compose, migrations, `.env.example`, health checks, and clear self-hosting documentation.
- **Explicit Non-Goals:** Do not implement `stdio` MCP transport, placeholder providers, oversized upfront scaffolds, or invented native OpenAI APIs.

**IMPORTANT:** Provider acceptance does not mean successful delivery; distinguish provider acceptance, actual delivery, bounce, and unknown outcomes.

**IMPORTANT:** Never automatically overwrite existing MX or SPF records. Preview DNS changes and obtain explicit confirmation.

**IMPORTANT:** Preserve original RFC 5322/MIME messages and use idempotency to prevent duplicate processing. Do not promise exactly-once delivery.

## 3. Pluggable Infrastructure & First-Run Configuration

### 3.1 Env-Only Core Infrastructure (Hidden from UI)

- **Database:** PostgreSQL (`DATABASE_URL`). Configured strictly via environment variables and never displayed or editable in the WebUI. Default Compose uses ParadeDB.
- **Attachment Storage:** S3-compatible object storage (`S3_*`). Configured strictly via environment variables and hidden from the UI. Default Compose uses RustFS.
- Stream large attachments directly to and from object storage without buffering full files in memory.

### 3.2 Pluggable Mail Providers

Only domain-level mail services are supported. Mailbox-level protocols (IMAP, POP3, SMTP account login) are explicitly out of scope, because every inbox must be able to choose its own address on a domain.

| Provider | Receiving | Sending |
| --- | --- | --- |
| Cloudflare | Email Routing + Worker | Email Service |
| Resend | Inbound webhooks | API |
| Amazon SES | Receipt rules + SNS | API |

**Ownership model (one direction only):** `Provider ← Domain ← Inbox ← Alias`.

- **Provider:** one set of vendor credentials and the capabilities they enable (receive, send). Not split by direction, no default provider. One provider can serve many domains and exposes a single webhook URL for all of them.
- **Domain:** must be verified before use; references one receiving provider and one sending provider (they may differ).
- **Inbox:** belongs to exactly one verified domain; its address is `local-part@domain`. Inboxes never reference providers. Each domain may have at most one catch-all inbox.
- **Alias:** belongs to an inbox; its address must be on a verified domain of the same organization.
- Routing is always derived through this chain. Changing a domain's provider takes effect for all its inboxes immediately. Missing or disabled providers fail explicitly; there is no fallback.

Keep separate `InboundProvider` and `OutboundProvider` adapter interfaces; a provider creates whichever adapters its capabilities allow. Implement provider capability discovery. Do not pretend every provider supports identical functionality.

### 3.3 First-Run Setup Wizard & Configuration Precedence

- **Mail providers are WebUI-only:** Because an organization can connect several providers, mail provider credentials (Cloudflare, Resend, Amazon SES) are never read from environment variables. They are created, tested and managed only in the WebUI (setup wizard or Providers page).
- **Application settings are WebUI-only:** AI models (embedding, reranker), sign-up policy, the webhook public URL and other application settings are configured only in the WebUI. Environment variables are limited to core infrastructure: `DATABASE_URL`, `BETTER_AUTH_SECRET` (the single application secret; credential encryption keys are derived from it), `BETTER_AUTH_URL`, `PORT` and `S3_*`. Do not add new environment variables without a strong reason.
- **Validation & Persistence:** Allow live connection testing before saving WebUI configurations. Encrypt WebUI-managed credentials at rest.
- **Bootstrap:** Always run database migrations on startup. The initial administrator account is created in the WebUI on first run (protected by a one-time setup token printed to the server log), never from environment variables.
- **Processes:** One image, one entry point. By default a single container runs both the web server and the background worker; the worker can be split into separate, horizontally scalable containers.
- **System notifications:** Invitations, password resets and operational alerts are delivered as in-app notifications. Do not require a system sender address.
- **Guided Setup:** Provide detailed, step-by-step setup tutorials for every supported third-party integration.

For third-party integrations, guide users through the actual configuration process:

1. Explain prerequisites and what the integration does.
2. Direct users to the relevant official platform dashboard and documentation.
3. Explain exactly where to navigate and what settings to configure.
4. Show how to create API keys, tokens, webhooks, or DNS records.
5. Clearly identify required permissions and configuration values.
6. Provide copyable URLs, configuration values and DNS records.
7. Guide users through verification and connection testing.
8. Provide troubleshooting instructions for common failures.

Support guided setup for Cloudflare, Resend, Amazon SES, custom domains, and optional AI model providers.

For environment-only infrastructure such as PostgreSQL and S3, provide detailed deployment documentation and configuration examples instead of exposing these settings in the WebUI.

**IMPORTANT:** Use current official vendor documentation and verified dashboard links. Never invent third-party settings, URLs, or configuration requirements.

The setup wizard should be resumable, skippable where appropriate, and accessible again from Settings. Clearly distinguish actions the application can automate from actions the user must perform externally.

The setup wizard and all its instructions must support the five first-release languages specified in Section 5.

## 4. Core Domain Functionality

### 4.1 Multi-User, Auth & Custom Domains

- **Organizations & Permissions:** Multi-user organizations/workspaces, memberships, organization roles, and granular inbox-level permissions with strict isolation.
- **Custom Domains:** Users can attach and manage custom domains. Automatically detect Cloudflare-managed domains and support one-click DNS/routing configuration.
- **Multiple Inboxes:** Users and organizations can create and manage multiple inboxes with custom sender display names and optional signatures.
- **Unified Inbox:** Users can see and manage emails across all authorized inboxes in a unified inbox view.
- **Sessions, API Keys & OAuth 2.1:**
  - Better Auth for authentication and session management.
  - WebUI API key management with granular permissions, organization/inbox scoping, expiration, revocation, and usage tracking.
  - OAuth 2.1 with account-level authorization, PKCE, consent screen, and selectable permissions/scopes.

### 4.2 Email Engine

- **Messaging:** Send, receive, reply, reply-all, and forward with `To`, `CC`, `BCC`, plain text, and HTML. Follow RFC 5322 and MIME conventions and preserve original message headers and metadata.
- **Threading & Organization:** Conversation threading via `Message-ID`, `In-Reply-To`, and `References`; labels, filtering, pagination, and message status tracking.
- **Drafts & Scheduling:** Draft creation, editing, and durable scheduled sending.
- **Attachments:** Upload, download, inline `CID` images, metadata preservation, and streaming storage.
- **Access Controls & Deduplication:** Allow/block lists for sending, receiving, and replies; idempotent outbound sending and inbound message deduplication.
- **Additional Features:** Auto-forwarding, automatic replies, filtering rules, webhooks, and email aliases.

### 4.3 Search & AI Indexing

- **Baseline Search (No AI Configured):** Full-text / BM25 search across senders, recipients, subjects, and bodies, leveraging ParadeDB BM25 when available, with a clean PostgreSQL fallback.
- **AI Search (Admin-Configured):** Admins can configure an Embedding model and an optional Reranker model. Once an Embedding model is configured, asynchronously index all existing and incoming emails.
- **Enhanced Search Mode:** When embeddings are configured, the public HTTP API and MCP search tools expose an `enhanced_search` parameter that runs BM25 + vector search + RRF + optional reranker.
- AI search must remain optional; ordinary email search must work without external AI services.

### 4.4 Metrics & Analytics

Provide a dedicated **Metrics / Analytics** dashboard for monitoring email activity, delivery performance, and provider health.

**Core Metrics:**

- Total outbound messages sent.
- Total recipients and submission attempts.
- Emails accepted by providers.
- Successfully delivered recipients.
- Delivery rate.
- Bounce count and bounce rate.
- Complaint count and complaint rate.
- Deferred, failed, and unknown deliveries.
- Total inbound emails received.
- Scheduled and queued emails.
- Provider-specific sending and delivery performance.

**Metrics Presentation:**

- Overview cards for key metrics.
- Time-series charts showing sending volume and delivery trends.
- Date range filters (24 hours, 7 days, 30 days, 90 days, custom).
- Breakdowns by organization, inbox, domain, and provider.
- Comparisons across time periods.
- Provider performance and failure statistics.
- Clear indication of data freshness and metric availability.

**Metric Accuracy:**

- Distinguish unique outbound messages from recipient counts and submission attempts.
- Calculate delivery rate as delivered recipients / (delivered + bounced recipients), using only recipients with known final outcomes.
- Exclude queued, deferred, pending, and unknown outcomes from final delivery-rate denominators.
- Calculate complaint rate using delivered recipients where reliable complaint data is available.
- Only report delivery and complaint metrics when the provider supplies sufficient evidence.
- If a provider cannot report delivery status, display `N/A` rather than inventing or estimating delivery numbers.
- Keep provider acceptance and actual delivery as separate metrics.

Optional open and click tracking may be supported when explicitly enabled and technically available. Do not enable tracking by default.

Use persistent provider events and delivery records as the source of truth. Support asynchronous aggregation and reconciliation.

Expose appropriate read-only metrics through the public API and MCP, respecting existing authorization scopes.

## 5. Frontend Design & User Experience

Build a modern, polished, minimal, and professional interface.

**Design Principles:**

- Clean and uncluttered visual hierarchy.
- Clear typography and restrained color usage.
- Consistent reusable components.
- Intuitive navigation and predictable interactions.
- Prioritize usability and information density over decorative effects.
- Avoid unnecessary gradients, excessive animations, and visual clutter.

**Responsive Design:**

- Fully responsive across desktop, tablet, and mobile.
- Desktop sidebar navigation with a compact mobile navigation pattern.
- Adapt inbox list/detail layouts to smaller screens.
- Responsive tables, charts, forms, and dialogs.
- Avoid horizontal overflow and unusable mobile layouts.

**Dark / Light Themes:**

- Fully support both dark and light themes.
- Respect the operating system preference by default.
- Provide a manual theme switcher.
- Persist the user's theme preference.
- Ensure consistent contrast, readability, and component styling in both themes.

### 5.1 Internationalization (i18n)

Implement complete UI internationalization from the first release.

**Initial Supported Languages:**

| Language | Locale |
| --- | --- |
| English | `en` |
| Simplified Chinese | `zh-CN` |
| Traditional Chinese | `zh-TW` |
| Japanese | `ja` |
| Spanish | `es` |

**Language Selection:**

- Automatically detect the browser's preferred language on first visit.
- Default to English if the detected language is unsupported.
- Provide a visible language switcher in the initial setup wizard and user settings.
- Persist language preferences per user.
- Allow users to change languages without reloading or losing their current workflow.
- For unauthenticated setup sessions, persist the selected locale appropriately.
- Respect the user's explicit language selection over automatic browser detection.

**Translation Coverage:**

- All navigation and menus.
- Buttons, labels, forms, and validation messages.
- Dashboard and analytics.
- Inbox and email management interfaces.
- Notifications, dialogs, tooltips and confirmation messages.
- Loading, empty, success and error states.
- Setup wizard and third-party integration tutorials.
- Settings, administration and onboarding.
- Documentation and contextual help presented within the WebUI.

**Localization Requirements:**

- Use centralized translation resources and stable translation keys.
- Never hardcode user-facing UI strings directly in components.
- Support interpolation, pluralization and locale-specific formatting.
- Format dates, times, numbers and relative timestamps according to the selected locale.
- Keep timezone configuration independent from language preferences.
- Preserve technical product names, protocol names, API identifiers and provider terminology where appropriate.
- Ensure translations are natural and consistent rather than literal word-for-word translations.
- Use English as the fallback language when a translation is unavailable. (Must be typesafe)
- Detect missing translation keys during development and testing.
- Avoid concatenating translated strings to construct sentences.
- The UI text and translations must be nature, end-user friendly, do not expose redundant tech details, and do not write shit like is XX not XX.
- Text design and translation must be done by Antigravity Gemini, not Codex

Keep API field names, enum values, MCP tool names and machine-readable identifiers locale-independent. Localize human-readable descriptions and messages where appropriate.

**Quality Requirements:**

- Verify all five languages across the main application workflows.
- Test locale switching, persistence, SSR and hydration.
- Ensure translated text does not break layouts, especially in Japanese and Chinese.
- Ensure both dark and light themes work correctly in every supported language.

### 5.2 Main Navigation

- Dashboard / Overview.
- Unified Inbox.
- Inboxes.
- Domains.
- Providers / Integrations.
- Metrics / Analytics.
- API & MCP.
- Settings.

### 5.3 Dashboard

- Show key email activity and delivery metrics.
- Display recent messages and activity.
- Highlight provider connection issues and failed deliveries.
- Provide quick access to common actions.

### 5.4 Inbox Experience

- Fast message listing and searching.
- Clear sender, subject, timestamp, and status presentation.
- Convenient thread reading and replying.
- Efficient attachment handling.
- Keyboard shortcuts where appropriate.

### 5.5 UX Quality

- Provide clear loading, empty, error, success, and confirmation states.
- Include useful tooltips and contextual explanations.
- Support keyboard navigation and accessible interactions.
- Use consistent feedback for asynchronous operations.
- Ensure important actions are easy to discover.

## 6. API Surface, MCP & Event Systems

Clearly separate internal UI communication from external programmable interfaces, while routing all of them through the same application service layer.

### 6.1 Internal WebUI ↔ Backend (TanStack Start Server Functions)

- All interactions between OpenAgentInbox's own frontend and backend (dashboard views, inbox UI, setup wizard, settings, API key management, OAuth consent, and metrics) must use TanStack Start Server Functions.
- Authenticated via Better Auth sessions.
- Internal only and not exposed in public API documentation.

### 6.2 Public External HTTP API (`/api/v1`)

- Provide a clean, versioned HTTP REST API designed for external programs, scripts, and integrations.
- Authenticated via scoped API keys or OAuth 2.1 tokens.
- Generate an OpenAPI specification directly from Zod schemas.
- Serve interactive API documentation using Scalar.
- Include appropriate read-only metrics endpoints.
- Support idempotency keys, cursor-based pagination, rate limiting, and consistent error responses.

### 6.3 Streamable HTTP MCP Server (`/mcp`)

- Implement an HTTP MCP server at `/mcp` using Streamable HTTP transport (do not implement `stdio`).
- Authenticate via scoped API keys or OAuth 2.1.
- Provide a modular MCP extension registry for registering additional tools, resources, and prompts cleanly.

Core MCP tools must cover:

- Inbox management.
- Message and thread listing, searching (including `enhanced_search`), and reading.
- Sending, replying, and forwarding.
- Draft management and scheduled sending.
- Attachment retrieval.
- Labels and allow/block lists.
- Event and subscription management.
- Read-only email metrics and analytics.

Expose MCP Resources and Prompts where they genuinely improve agent workflows.

### 6.4 Event System & MCP Events

- Build a persistent, provider-independent event system using the transactional outbox pattern.
- Implement MCP event tools/methods: `events/list`, `events/subscribe`, and `events/unsubscribe`, supporting `message.received` and other core lifecycle events.
- Support persistent subscriptions with filters, expiration, renewal, and revocation.
- Deliver signed webhooks using Standard Webhooks, with retries, exponential backoff, event IDs, and idempotency.
- Send metadata-only payloads in webhook events so consumers retrieve full email content through authorized MCP tools or HTTP API calls.
- Ensure event delivery is independent of the core email processing lifecycle.

## 7. Implementation Strategy

**Step 0 — Inspect & Propose:** First inspect the existing repository and produce a concise architecture proposal, dependency choices, database schema, unsupported provider capability matrix, and architectural trade-offs before writing code.

**Incremental Delivery:** Implement in stages and verify each stage with automated tests before expanding.

1. **Foundation, Auth & Infrastructure:** Bun workspace, TanStack Start shell, Drizzle/ParadeDB migrations, RustFS streaming storage, Better Auth (Organizations, API Keys, admin bootstrap), encrypted config layer, guided setup wizard, responsive frontend foundation, i18n infrastructure and translation resources for all five languages, dark/light themes, and Docker Compose (`db`, `rustfs`, `web`, `worker`).

2. **Core End-to-End Email Workflow:** Inbox CRUD, RFC 5322/MIME engine, initial provider adapters, threading, attachments + PDF/DOCX extraction, drafts/scheduling, labels, allow/block lists, deduplication, delivery tracking, basic metrics, and core WebUI.

3. **Provider Expansion & Custom Domains:** Cloudflare Email Routing/Workers, Cloudflare Email Service, Amazon SES, Resend (inbound + outbound), Cloudflare DNS auto-detection and one-click setup, provider-specific delivery events and metrics.

4. **Public HTTP API, Scalar Docs & AI Search:** Versioned `/api/v1` endpoints, OpenAPI + Scalar documentation, ParadeDB BM25 search, admin Embedding/Reranker configuration, background indexing, `enhanced_search` (BM25 + vector + RRF + reranker), and metrics endpoints.

5. **HTTP MCP, OAuth 2.1 & MCP Events:** `/mcp` Streamable HTTP server, extension registry, OAuth 2.1 PKCE + consent flow, transactional outbox, `events/*` tools, Standard Webhooks delivery worker, metrics tools, and TanStack Intent skills.

Explicitly document unsupported provider capabilities and trade-offs throughout development so the final product is genuinely usable, self-hostable, and ready for long-term open-source maintenance.

**Development Discipline:** Work incrementally, prioritize complete end-to-end functionality, and never claim a feature is implemented unless its actual behavior has been verified.