# Provider Capabilities & Unsupported Feature Matrix

OpenAgentInbox normalizes provider capabilities explicitly rather than pretending every mail provider offers identical delivery, inbound, or DNS features.

## 1. Outbound Provider Capability Matrix

| Provider | Protocol / API | Acceptance Signal | Final Delivery Tracking (`delivered` / `bounced`) | Complaint Tracking (`complained`) | Custom Headers & Attachments | Rate / Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **SMTP** | `TLS` / `STARTTLS` (`nodemailer`) | Yes (`250 OK` -> `accepted`) | **No** (`N/A` in Metrics) | **No** (`N/A` in Metrics) | Yes | SMTP server acceptance never proves inbox delivery. Metrics display `N/A` for delivery/complaint rates. |
| **Cloudflare Email Service** | REST API (`POST /accounts/{account_id}/email/sending/send`) or SMTP (`smtp.mx.cloudflare.net:465`) | Yes | **Limited**. REST records explicit synchronous delivery or permanent bounce responses. Queued and SMTP submissions report acceptance. | **No** (`N/A`) | Yes (REST JSON & MIME via SMTP) | Requires a sending domain and an API token with Email Sending write permission. [Cloudflare Email Sending API](https://developers.cloudflare.com/api/resources/email_sending/) |
| **Amazon SES** | AWS SES API v2 (`@aws-sdk/client-sesv2`) | Yes (`MessageId`) | **Yes** (via Configuration Set + SNS notifications) | **Yes** (via SNS Complaint notifications) | Yes (raw MIME supported) | Requires SNS topic webhook configured for `Delivery`, `Bounce`, and `Complaint` notifications to compute final rates. |
| **Resend** | Resend REST API | Yes (`id`) | **Yes** (via signed Svix webhooks: `email.delivered`, `email.bounced`, `email.delivery_delayed`) | **Yes** (`email.complained` webhook) | Yes | Requires webhook endpoint registered at `resend.com/webhooks` with signing secret for final delivery metrics. |

## 2. Inbound Provider Capability Matrix

| Provider | Ingestion Mechanism | Preserves Raw RFC 5322 `.eml` | Real-Time Push vs Polling | Folder / Flag Sync | Limitations & Trade-Offs |
| --- | --- | --- | --- | --- | --- |
| **IMAP** | `imapflow` (`IDLE` + polling fallback) | Yes | Push (`IDLE`) when server supports it; automatic polling fallback | Partial (UID cursor tracking; read/unread state managed in OpenAgentInbox) | Connections may drop behind NAT/firewalls; worker maintains `sync_cursors` (`uidValidity`, `lastUid`) and reconnects cleanly. |
| **POP3** | TLS / STARTTLS POP3 with `UIDL` deduplication | Yes | Polling only (**No IDLE**) | **No** (no folders, no server-side labels) | `UIDL` set persisted per inbox to avoid duplicates; does not delete messages by default unless configured. |
| **Cloudflare Email Routing / Workers** | Cloudflare Email Worker forwards raw MIME to signed `/webhooks/inbound/cloudflare/:connectionId` | Yes | Real-time HTTP push | **No** | Cloudflare Email Routing delivers to a Worker, not directly to external HTTP endpoints; OpenAgentInbox generates the Worker snippet and HMAC verification secret. |
| **Resend Inbound** | Signed Svix `email.received` webhook -> fetches full email & attachments via Resend Receiving API | Yes (when raw/MIME available; otherwise reconstructed + headers preserved) | Real-time HTTP push + API pull | **No** | `email.received` webhooks are metadata-only; adapter calls `emails.receiving.get` and `emails.receiving.attachments.list` using the configured API key. |
| **Amazon SES Inbound** | SES Receipt Rule (`S3Action` + `SNSAction`) -> signed SNS webhook `/webhooks/inbound/ses/:connectionId` | Yes (fetched from S3 bucket or SNS content) | Real-time HTTP push + S3 stream | **No** | Requires AWS SES Receipt Rule Set (`@aws-sdk/client-ses` / AWS Console) + SNS HTTPS subscription auto-confirmation + S3 read IAM permission when `S3Action` is used. |

## 3. Infrastructure & AI Capability Notes

- **Database & BM25 Search:** ParadeDB (`paradedb/paradedb:latest`) provides native `pg_search` BM25 and `pgvector`. When running against standard PostgreSQL or PGlite (e.g., local test suite), OpenAgentInbox automatically degrades gracefully to PostgreSQL `tsvector` + `ts_rank_cd` for baseline search and skips vector operations unless `pgvector` and an admin embedding provider are configured.
- **Metrics Accuracy Policy:** Delivery rate is computed strictly as `delivered / (delivered + bounced)` using only recipients with known final outcomes. Queued, deferred, pending, and unknown outcomes are excluded from denominators. When a provider connection has `supportsDeliveryEvents = false` (e.g., plain SMTP), the UI and API report `null` / `N/A` instead of fabricating delivery rates.

## 4. Backend Integration

- **Webhook endpoints** use the connection ID from the assigned provider. Cloudflare Worker ingestion uses `/webhooks/inbound/cloudflare/<connectionId>`. Resend uses `/webhooks/inbound/resend/<inboundId>` for `email.received` and `/webhooks/events/resend/<outboundId>` for delivery events. For SES, configure separate SNS topic subscriptions to `/webhooks/inbound/ses/<connectionId>` using the applicable inbound or outbound connection ID. The Resend outbound webhook signing secret and SES outbound topic ARN enable delivery tracking. [Resend receiving docs](https://resend.com/docs/inbound-emails), [Amazon SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)
- **Cloudflare DNS** uses `CLOUDFLARE_DNS_API_TOKEN` with zone read and DNS write permission. Publish the domain ownership TXT record first. The DNS preview returns the changes, an expiration, and a confirmation token for protected changes. Applying a protected change requires that token and the original preview expiration. [Cloudflare DNS API](https://developers.cloudflare.com/api/resources/dns/subresources/records/)
- **Polling** stores IMAP UID validity and the latest processed UID, or the POP3 UIDL cursor, after ingestion succeeds. Worker leases recover abandoned jobs. If an SMTP submission cannot be confirmed after a transport interruption, its outcome is recorded as unknown. The worker can retry a known temporary rejection.
