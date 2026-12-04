# OpenAgentInbox Cloudflare Email Worker

This Worker forwards the original MIME bytes from Cloudflare Email Routing to your OpenAgentInbox Cloudflare inbound connection. Before deployment, set `BETTER_AUTH_URL` to your instance's public HTTPS origin, create the inbound connection, and select it on the receiving inbox. Copy the connection's webhook URL and signing secret.

## Deploy and connect

1. Sign in to Cloudflare and connect your GitHub account when prompted. The button imports this Worker as a standalone project from the public OpenAgentInbox repository. [Deploy to Cloudflare documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FNyrest%2FOpenAgentInbox%2Ftree%2Fmaster%2Fintegrations%2Fcloudflare-email-worker)

2. In the deployment form, replace the example `OAI_WEBHOOK_URL` with the HTTPS URL from **Providers → Deploy Worker**. Set `OAI_WEBHOOK_SECRET` to the signing secret for that same connection. The secret must contain at least 32 UTF-8 bytes. When configuring an existing Worker, use **Workers & Pages → your Worker → Settings → Variables and Secrets** and set `OAI_WEBHOOK_SECRET` as a **Secret**. After deploying, open `/health` on the Worker's URL and check for `configured: true`. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
3. In Cloudflare, open **Compute → Email Service → Email Routing** for your domain. Create or edit the address rule, choose **Send to a Worker**, and select the deployed Worker. Send a test email and check the target OpenAgentInbox inbox. [Cloudflare Email Routing setup](https://developers.cloudflare.com/email-service/get-started/route-emails/)

## Deploy with Wrangler

Run these commands in `integrations/cloudflare-email-worker/` with Node.js 22.12 or later.

```sh
npm ci
npx wrangler login
npm run configure -- https://inbox.example.com/webhooks/inbound/cloudflare/CONNECTION_ID
npx wrangler secret put OAI_WEBHOOK_SECRET
npx wrangler deploy
```

Use your connection URL in the `configure` command. It updates `wrangler.jsonc` and prints the next steps. Wrangler prompts for the secret and can create the Worker on first use. Then bind Email Routing as described above.

Under `vars` in `wrangler.jsonc`, optionally add `ALLOWED_RECIPIENT_DOMAINS` with a comma-separated list of exact domains, or set `MAX_MESSAGE_BYTES` to lower the 25 MiB default. The Worker uses a maximum of three attempts for network failures and HTTP 5xx responses. If the handler still fails, Cloudflare returns a temporary SMTP response so the sending server can retry. OpenAgentInbox deduplicates byte-identical MIME requests. [Cloudflare Email Worker error handling](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)

For local development, copy `.dev.vars.example` to `.dev.vars` and enter your secret. Run `npm run configure` to set the webhook URL and `npm run dev` to start Wrangler. Run `npm run typecheck` and, with Bun installed, `npm test`. The adapter interoperability test runs in the OpenAgentInbox checkout where the receiver package is available.
