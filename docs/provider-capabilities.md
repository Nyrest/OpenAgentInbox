# Provider capabilities

## Outbound

| Provider | Submission | Delivery evidence | Complaint evidence | Message format and limits |
| --- | --- | --- | --- | --- |
| Cloudflare Email Service | Structured or raw REST. Choose SMTP in the provider settings for acceptance-only transport. | REST can report immediate delivery and permanent bounces. Queued recipients lack final evidence. | `N/A` | Raw REST handles inline attachments and multiple reply-to addresses. Suppressed recipients are recorded as failed. [Cloudflare Email Sending API](https://developers.cloudflare.com/api/resources/email_sending/) |
| Amazon SES | SES v2 `SendEmail` returns a `MessageId` on acceptance. | Delivery and bounce notifications require the configured events SNS topic. | Complaint notifications on that topic. | Raw MIME or formatted SES v2 submission. [SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html), [SES SNS notifications](https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html) |
| Resend | REST `POST /emails` returns an `id` and supports submission idempotency keys. | Signed `email.delivered` and `email.bounced` webhooks. Delivery delays remain deferred. | Signed `email.complained` webhook. | Structured headers, attachments and inline content IDs. The connection test lists domains and needs a full-access key. [Resend Send Email](https://resend.com/docs/api-reference/emails/send-email), [Resend webhooks](https://resend.com/features/webhooks) |

## Inbound

| Provider | Ingestion | Original MIME | Setup and limitations |
| --- | --- | --- | --- |
| Cloudflare Email Routing / Workers | A routing rule sends email to an Email Worker, which posts raw MIME to the provider webhook. | Yes. | Guided setup deploys the Worker and configures its signing secret. Verify routing end to end with a test email. [Cloudflare Routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/) |
| Resend | A signed `email.received` notification triggers requests to the Receiving API. | Uses `raw.download_url` when present. Otherwise the adapter reconstructs MIME from the available bodies, headers, and attachments and records that provenance. | Raw download URLs expire. The webhook itself carries metadata. [Resend Receiving API](https://resend.com/docs/api-reference/emails/retrieve-received-email), [Webhook verification](https://resend.com/changelog/managing-webhooks-via-api#verify-webhook-requests) |
| Amazon SES | Validated SNS delivers an S3 receipt notification or inline MIME from a standalone SNS receipt action. | Downloads from the configured S3 bucket and optional prefix, or decodes inline SNS MIME. | Set SNS on the S3 receipt action to receive the S3-backed notification. Standalone SNS receipt actions have a 150 KB limit. Use base64 encoding for exact inline bytes. [SES S3 action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-s3.html), [SES SNS action](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-action-sns.html), [SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html) |

## Backend integration

- Each connection has one URL at `/webhooks/providers/<providerId>`. Resend uses one signing secret for `email.received` and delivery events. SES dispatches inbound and delivery notifications by their distinct SNS topic ARNs. Cloudflare sends incoming MIME to this URL.
- Each domain uses one mail service. The connection supplies its receiving and sending capabilities and can be shared across domains. Existing split routes stay in effect until an administrator chooses a single service.
- Connect Cloudflare with the scoped API token from the setup guide. Resend can send with an API key. Add a webhook secret to receive and record delivery events. SES requires a region. Organization-created SES providers also require explicit AWS credentials. Configure an inbound SNS topic for receiving and a separate events topic for delivery tracking.
- Cloudflare mail accounts need DNS Read for conflict checks and readback. Only domains using other mail providers can connect a separate Zone Read + DNS Edit token for DNS automation. MX and SPF changes in that flow require a signed preview and confirmation. [Cloudflare DNS API](https://developers.cloudflare.com/api/resources/dns/subresources/records/)
- On a clean domain, [Email Routing](https://developers.cloudflare.com/api/email-routing/methods/enable/) creates and locks the reviewed MX and SPF records. Resolve conflicting MX or SPF records in Cloudflare before activation. Email Sending provisions its own records. Setup checks the service state and public DNS while those records propagate. Cloudflare setup is automatic. An active zone visible to a linked receiving or sending account verifies the zone and its subdomains without an ownership TXT record.
- Delivery rate is `delivered / (delivered + bounced)` using known final recipient outcomes. Complaint rate requires complaint evidence and delivered recipients. Ambiguous submissions remain unknown.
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
