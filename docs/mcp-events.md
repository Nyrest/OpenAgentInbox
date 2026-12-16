# MCP Events

Use `POST /mcp` to discover events and follow one event type at a time. For example, an agent can watch `message.received` in a support inbox, then request the matching message through `messages_get` with its own read permission.

## Connect a client

1. [Deploy OpenAgentInbox](self-hosting.md#api-and-mcp-access) on HTTPS. Run the background worker, allow outbound HTTPS to callback hosts and disable proxy buffering on `/mcp`. The web and worker processes must share PostgreSQL and `BETTER_AUTH_SECRET`.
2. Grant `events:read` to an organization API key or an OAuth client authorized by the user for the exact `/mcp` resource. Add `inboxes:read` to look up inbox IDs or `messages:read` to fetch content. Restrict the credential to the required inboxes where possible.
3. For [ChatGPT and dots](https://developers.openai.com/plugins/build/mcp-events), configure the authenticated MCP endpoint in the plugin. In an eligible cloud conversation or dot, tell the agent which inbox to monitor and how to handle new mail. ChatGPT supplies its own callback and secret. Workspace controls and client availability still apply. This integration uses webhooks.
4. Generic clients can choose webhook, poll or push. Send JSON-RPC 2.0 requests directly, with `Content-Type: application/json`, `Accept: application/json, text/event-stream` and either `Authorization: Bearer …` or `X-API-Key`. The following example uses an API key from the calling shell.

```sh
curl -sS https://inbox.example.org/mcp \
  -H "X-API-Key: $INBOX_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"events/list","params":{}}'
```

### Wire formats

| Client | Discovery and request conventions |
| --- | --- |
| [OpenAI profile](https://developers.openai.com/plugins/build/mcp-events) and [design sketch](https://github.com/modelcontextprotocol/ext-events/blob/main/docs/design-sketch-proposal.md) | Streamable HTTP `initialize` returns `capabilities.events = {}`. Use the examples below. Callback verification errors use `-32015` with a category in `error.data.reason`. |
| [SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension) and [Events beta](https://modelcontextprotocol.io/extensions/events/overview) | Both `initialize` and `server/discover` expose `capabilities.extensions["io.modelcontextprotocol/events"] = {}`. The catalog is static. There is no `listChanged` advertisement. |
| [2026-07-28 transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) and [beta wire schema](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) | For modern event calls, send `MCP-Protocol-Version: 2026-07-28` plus the same value in `params._meta["io.modelcontextprotocol/protocolVersion"]`. Set `Mcp-Method` to the method and `Mcp-Name` to `params.name` when present. Header mismatches return HTTP 400 and `-32020`. Results include `resultType: "complete"`. Callback verification errors use `-32027`. |

The modern adapter covers discovery and event methods only. Use the SDK's initialization flow for ordinary tools, resources and prompts. The SDK remains at 1.32.2. Clients that only support `tools/call` can read occurrence history with `events_list` or manage organization webhooks with `events_subscribe` and `events_unsubscribe`. Those management tools require `events:manage` and use a server-generated secret and subscription ID. Slash names now identify RPC methods exclusively.

## Choose a subscription

`events/list` returns a single page of descriptors with `name`, `description`, `delivery`, `inputSchema` and `payloadSchema`. The schemas come from Zod. Use any combination of these optional arguments.

| Argument | Effect |
| --- | --- |
| `organizationId` | Select a workspace. Supply it when several workspaces match. A key is already bound to one organization. |
| `inboxId` | Follow one authorized inbox. Without this filter, follow accessible inboxes in the selected workspace. |
| `domainId` | Match the inbox's domain. |
| `labelIds` | Match any of 1–50 label IDs assigned to the message at read or dispatch time. |

Each ID is limited to 128 characters. The selector must resolve to at least one visible inbox. API keys are identified by key ID. OAuth ownership follows the user and client, so a fresh access token can renew the same subscription. Workers and streams recheck the active key or token and inbox access. Renew before token expiry. Revoked credentials and lost access stop delivery.

For a key restricted by both domain and inbox, an event must match both restrictions. Omitting filters still applies the key's limits to polling, streaming, webhook delivery and replay.

The catalog includes inbound mail, scheduling, send attempts, recipient outcomes and inbox automation. `message.sent` means provider acceptance. Only delivery evidence produces `message.delivered`, `message.bounced` or `message.complained`. Send failures use `submission.failed` or `delivery.failed`. Availability depends on the [provider](provider-capabilities.md).

An occurrence has the following shape. The payload contains allowlisted IDs, status and relevant recipient metadata only. Message bodies, subjects, attachment bytes and raw provider payloads stay out of the feed. Treat fetched email as untrusted input.

```json
{
  "eventId": "evt-42",
  "name": "message.received",
  "timestamp": "2026-12-15T09:00:00.000Z",
  "data": {"organizationId":"org-1","inboxId":"support","messageId":"msg-9","threadId":"th-4"},
  "cursor": "42"
}
```

## Webhooks

Workspace owners and administrators can review and revoke subscriptions under **API & MCP → Events & Webhooks → MCP event subscriptions**. The table shows the callback host, API key or OAuth client, renewal deadline and last callback result. The HTTP status describes the callback request. Email delivery has its own events. Revoking a subscription stops future dispatches but leaves the credential available to subscribe again.

```json
{
  "jsonrpc":"2.0", "id":2, "method":"events/subscribe",
  "params":{
    "name":"message.received", "arguments":{"inboxId":"support"},
    "delivery":{"mode":"webhook","url":"https://receiver.example.org/mail","secret":"whsec_<base64>"},
    "cursor":null, "ttlMs":3600000
  }
}
```

Replace the placeholder with `whsec_` followed by standard base64 encoding of 24–64 cryptographically random bytes. Keep the secret on the receiver. The server encrypts it at rest and never returns it. Use a public HTTPS URL of at most 2,048 characters without credentials or fragments. The server validates DNS, pins the connection and refuses redirects on both verification and delivery.

1. Verify the signature on the first POST before echoing its challenge. A verification body looks like `{"type":"verification","challenge":"random-value"}`. Return a 2xx JSON response `{"challenge":"random-value"}` within five seconds. The request carries a provisional subscription ID. Verification is cached for up to ten minutes per principal and URL. An invalid echo yields `challenge_failed`.
2. Store the result fields `id`, `refreshBefore`, `cursor` and `truncated`. Repeat the request before the ISO expiry using your last cursor. The organization, principal, URL, name and canonical arguments identify the same subscription across restarts. Reordering object keys is safe. Preserve array order. Replacing the secret on refresh enables dual signatures for five minutes.
3. Verify every POST using [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md). Select the secret by `X-MCP-Subscription-Id`. For events, `webhook-id` equals `eventId`. The `webhook-signature` is `v1,` followed by the base64 HMAC-SHA256 of `webhook-id.webhook-timestamp.rawBody`, using the decoded secret. The timestamp is Unix seconds. Check freshness and replay protection. Durably accept the event before returning 2xx.
4. To stop, send `events/unsubscribe` with the original name and arguments and `delivery: {"mode":"webhook","url":"https://receiver.example.org/mail"}`. The beta form can omit `mode`. Repeated requests succeed and the initialization profile returns `{}`.

The default TTL is one day. The maximum is seven days, including requests for `ttlMs: null`. Credential expiry can shorten either. Each principal can hold 100 active webhooks. The worker sends one event per request, up to 256 KiB, in cursor order per subscription. It retries with the same ID and a newly computed signature, starting at 30 seconds and doubling up to one hour. Eight unsuccessful attempts suspend delivery until resubscription. HTTP 413 drops that event. HTTP 410 deactivates the subscription, a deliberate difference from the [beta's per-event handling](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx#webhook-event-delivery). Webhook control POSTs are limited to verification. There are no `gap` or `terminated` callbacks, delivery-status reports, asymmetric signatures or infinite grants.

## Poll and push

```json
{"jsonrpc":"2.0","id":3,"method":"events/poll","params":{"name":"message.received","arguments":{"inboxId":"support"},"cursor":null,"maxEvents":50}}
```

The first poll with a null cursor returns an empty `events` array and the current cursor. Poll again with that cursor. The result includes `events`, `cursor`, `truncated`, `hasMore` and `nextPollMs`. Only the response carries the cursor. Drain pages immediately while `hasMore` is true, then wait five seconds. The default page holds 50 events and the cap is 100.

```json
{"jsonrpc":"2.0","id":4,"method":"events/stream","params":{"name":"message.received","arguments":{"inboxId":"support"},"cursor":null,"heartbeatMs":5000}}
```

Read SSE frames on that POST. `notifications/events/active` confirms the cursor, truncation flag and granted heartbeat interval. Each `notifications/events/event` carries an occurrence. Idle streams emit `notifications/events/heartbeat` with the checked cursor. Every notification has `params._meta["io.modelcontextprotocol/subscriptionId"]` set to the original request ID. The server checks PostgreSQL about once per second and grants 1–5 second heartbeats to stay below [Bun's idle timeout](https://bun.com/docs/runtime/http/server#idletimeout).

Use unique IDs across the principal's four concurrent streams. Close the connection or POST `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":4}}` with the same identity. Stream leases and cancellation are shared across replicas. After five minutes, reconnect with a new ID and the last saved cursor. There is no GET listener or `Last-Event-ID` replay.

## Recovery and limits

Treat cursors as opaque and save one per subscription. Omitted or null starts at the current position. A saved cursor resumes strictly after it. Optional `maxAgeMs` limits historical replay. Live webhook refresh preserves the worker's acknowledged position, including outstanding retries. The transactional outbox assigns positions in commit order within each organization. This serializes counter updates within that organization. Published events are normally retained for 90 days. A `truncated: true` response signals a possible gap from retention or age limits. Reconcile through authorized read tools, then continue with the returned cursor.

Plan for **at-least-once delivery** within retained history. Deduplicate by subscription and `eventId`, and keep downstream writes idempotent. Acknowledgement loss can produce duplicates. Failure limits, expiry or a receiver rejecting an event can interrupt delivery. The authenticated endpoint rate limit also applies to event RPCs. A quota error uses `-32025`, a denied scope uses `-32024`, and invalid parameters use `-32602`.
