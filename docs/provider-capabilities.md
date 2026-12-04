# Provider capabilities

## Outbound

| Provider | Submission | Delivery evidence | Complaint evidence | Message format and limits |
| --- | --- | --- | --- | --- |
| SMTP | Nodemailer with validated implicit TLS or required STARTTLS. Successful recipients are recorded as accepted when the server accepts the message. | Acceptance only. Delivery rate is `N/A`. | `N/A` | Raw MIME, including headers and attachments. [RFC 5321 §6.1](https://www.rfc-editor.org/rfc/rfc5321#section-6.1) |
| Cloudflare Email Service | Structured REST `/email/sending/send`, raw REST `/email/sending/send_raw`, or implicit TLS SMTP at `smtp.mx.cloudflare.net:465`. | The REST response can report immediate delivery and permanent bounces. Queued recipients have no final outcome in this adapter. SMTP is acceptance only. | `N/A` | The adapter uses raw REST for inline attachments and multiple reply-to addresses. Structured REST supports custom headers and attachments. Suppressed recipients reported by the API are recorded as failed. [Cloudflare Email Sending API](https://developers.cloudflare.com/api/resources/email_sending/) |
| Amazon SES | SES v2 `SendEmail` returns a `MessageId` when the request is accepted. | Delivery and bounce notifications on the outbound connection's configured SNS topic. | Complaint notifications on that topic. | Raw MIME or formatted SES v2 submission. Use an SNS configuration set event destination or SES identity notifications. [SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html), [SES SNS notifications](https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html) |
| Resend | REST `POST /emails` returns an `id` and supports submission idempotency keys. | Signed `email.delivered` and `email.bounced` webhooks. Delivery delays remain deferred. | Signed `email.complained` webhook. | Structured headers, attachments, and inline content IDs. Configure an outbound webhook signing secret. The read-only connection test lists domains and needs a full-access key. [Resend Send Email](https://resend.com/docs/api-reference/emails/send-email), [Resend webhooks](https://resend.com/features/webhooks) |

## Inbound

| Provider | Ingestion | Original MIME | Mailbox state and limitations |
| --- | --- | --- | --- |
| IMAP | ImapFlow opens a configured mailbox read-only and fetches by UID. `IDLE` wakes retrieval when available, with periodic polling as a fallback. | Complete source within the adapter's size limit. | The worker tracks UIDVALIDITY and the last processed UID. It does not mirror folder hierarchies or server flags. Both validated implicit TLS and required STARTTLS are supported. [RFC 9051](https://www.rfc-editor.org/rfc/rfc9051) |
| POP3 | Polls `UIDL` and retrieves messages with `RETR` over implicit TLS or the `STLS` upgrade. | Byte-preserving retrieval with POP3 dot-stuffing removed. | Uses a single maildrop, requires `UIDL`, and leaves server copies in place. The cursor keeps seen UIDLs for messages currently on the server. [RFC 1939](https://www.rfc-editor.org/rfc/rfc1939), [RFC 2595 §4](https://datatracker.ietf.org/doc/html/rfc2595#section-4) |
| Cloudflare Email Routing / Workers | A routing rule sends email to an Email Worker, which posts raw MIME to `/webhooks/inbound/cloudflare/<connectionId>`. | Yes. | Configure the same secret on the inbound connection and in the Worker's `OAI_WEBHOOK_SECRET`. The request signs the timestamp, envelope, path and MIME digest. Routing needs a test email to verify it end to end. [Cloudflare Routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/) |
| Resend | A signed `email.received` notification triggers requests to the Receiving API. | Uses `raw.download_url` when present. Otherwise the adapter reconstructs MIME from the available bodies, headers, and attachments and records that provenance. | Raw download URLs expire. The webhook itself carries metadata. [Resend Receiving API](https://resend.com/docs/api-reference/emails/retrieve-received-email), [Webhook verification](https://resend.com/changelog/managing-webhooks-via-api#verify-webhook-requests) |
| Amazon SES | Validated SNS delivers an S3 receipt notification or inline MIME from a standalone SNS receipt action. | Downloads from the configured S3 bucket and optional prefix, or decodes inline SNS MIME. | Set SNS on the S3 receipt action to receive the S3-backed notification. Standalone SNS receipt actions have a 150 KB limit. Use base64 encoding for exact inline bytes. [SES S3 action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html), [SES SNS action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-sns.html), [SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html) |

## Backend integration

- Cloudflare's inbound webhook uses its inbound connection ID. Resend uses `/webhooks/inbound/resend/<inboundId>` and `/webhooks/events/resend/<outboundId>`. SES uses `/webhooks/inbound/ses/<connectionId>` for both directions, with the appropriate topic and connection ID for each.
- The Cloudflare REST capability descriptor flags delivery and bounce evidence and uses `acceptance_only` for its tracking mode because evidence comes from the submission response. SES and Resend advertise `webhook` mode only when their outbound connection has the corresponding SNS topic or signing secret.
- Resend and SES expose outbound tags. The Resend adapter submits structured content and sends a provider-side idempotency key. IMAP's folder capability refers to selecting the folder to sync. Server flag sync is unavailable across inbound adapters.
- An IMAP or POP3 mailbox can serve one active inbox per workspace. Duplicate configurations are compared by protocol, host, port, username, and IMAP folder. A server can expose the same mailbox through different hosts, ports, or protocols, so configure it under one connection. Existing shared assignments pause polling until a manager deactivates or reassigns the extra inboxes. Messages that exceed the download limit stay on the provider and the worker advances its cursor so later mail can be imported.
- Cloudflare DNS requires zone read and DNS write access through `CLOUDFLARE_DNS_API_TOKEN` and a verified domain ownership TXT record. Protected MX and SPF changes require the confirmation token and expiration from the exact DNS preview. [Cloudflare DNS API](https://developers.cloudflare.com/api/resources/dns/subresources/records/)
- Delivery rate is `delivered / (delivered + bounced)` when final recipient evidence exists. Deferred, queued, pending, and unknown recipients are excluded. Complaint rate requires complaint tracking and delivered recipients. An ambiguous SMTP submission is recorded as unknown. A verified temporary rejection can be retried.
- Baseline search uses BM25 when the ParadeDB index is available and PostgreSQL full-text ranking otherwise. Enhanced search requires an embedding configuration. Vector ranking uses pgvector when present or exact cosine similarity over stored embedding arrays.

## AI Features

Platform administrators can select an embedding model and an optional reranker in **Settings → AI Features**. Cloudflare Workers AI uses your account URL, `https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai`. Custom accepts a base URL or a compatible inference endpoint. The other presets use fixed provider URLs.

| Provider | Default embedding model | Default reranker | Model catalog |
| --- | --- | --- | --- |
| OpenAI | `text-embedding-3-small` | Unavailable | Requires an API key. [Models API](https://developers.openai.com/api/reference/resources/models/methods/list) |
| Google AI Studio | `gemini-embedding-2` | Unavailable | Requires an API key. [Models API](https://aistudio.google.com/api-reference/models/list-models) |
| Cloudflare Workers AI | `@cf/qwen/qwen3-embedding-0.6b` | `@cf/baai/bge-reranker-base` | Requires an account URL and API token. [Model catalog API](https://developers.cloudflare.com/api/typescript/resources/ai/subresources/models/methods/list/) |
| OpenRouter | `openai/text-embedding-3-small` | `cohere/rerank-v3.5` | Public catalog. Inference requires an API key. [Models API](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties) |
| Vercel AI Gateway | `openai/text-embedding-3-small` | `cohere/rerank-v3.5` | Public catalog. Inference requires an API key. [Models API](https://vercel.com/docs/ai-gateway/models-and-providers#filtering-models-by-type) |
| Cohere | — | `rerank-v5.0-pro` | Requires an API key. [Models API](https://docs.cohere.com/reference/list-models) |
| Jina | — | `jina-reranker-v3.5` | Public catalog. Inference requires an API key. [Models API](https://api.jina.ai/docs) |
| Custom | Enter a model ID | Enter a model ID | Autocomplete uses a compatible model catalog when the service exposes one. Manual entry works with compatible inference APIs. |
