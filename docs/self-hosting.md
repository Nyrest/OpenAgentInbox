# Self-hosting OpenAgentInbox

This version requires a fresh PostgreSQL database. Keep a backup of any earlier pre-release deployment and start this version with an empty database. There is no upgrade path from those builds.

## Requirements

Use Docker with the Compose plugin and access to the image registries. The publishing workflow targets Linux AMD64 and ARM64. Install OpenSSL to generate secrets. For public access, prepare a hostname and an HTTPS reverse proxy.

For the default stack, download [compose.yaml](../compose.yaml) and [.env.example](../.env.example) into the same directory. A source checkout and Docker Buildx are needed only if you build the app image locally. [Dockerfile frontend requirements](https://docs.docker.com/reference/dockerfile/#copy---parents)

## Quick start

1. Copy the template with `cp .env.example .env`.
2. Generate four separate values with `openssl rand -hex 32` and use them for `BETTER_AUTH_SECRET`, `POSTGRES_PASSWORD`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Set `BETTER_AUTH_URL` to the browser-facing origin. Keep `.env` private and back up the application secret.
3. Run `docker compose up -d`. This starts ParadeDB, RustFS, and the app. The app starts the web server and worker together.

### Image selection and local builds

Compose defaults to `ghcr.io/nyrest/openagentinbox:latest`. Set `OAI_IMAGE` to a full image reference to select a version, digest, or the `edge` tag. The publishing workflow uses `edge` for pushes to `master` and publishes a version tag and `latest` for releases tagged with a version such as `v1.2.3`.

The Compose files keep both `image` and `build` and use Docker Compose's default pull policy. On a host without the image, Compose tries the registry first. If the image is unavailable there and in the local cache, Compose falls back to building the app from the local source. From a checkout, `docker compose up -d --build` forces a build. For an image-only deployment, `docker compose up -d --no-build` surfaces pull failures without a build attempt. [Compose build rules](https://docs.docker.com/reference/compose-file/build/#using-build-and-image) · [Compose up options](https://docs.docker.com/reference/cli/docker/compose/up/)

For maintainers, GHCR initially makes new packages private. After the first successful publish, set the package visibility to **Public** to allow anonymous pulls. [GitHub package visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

## Environment reference

### Required

| Variable | Where it applies | Value |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | All deployments | At least 32 bytes. Use the same secret for every app and worker that shares the database. |
| `BETTER_AUTH_URL` | All deployments | Browser-facing HTTP(S) origin, with no path or query. The default is `http://localhost:3000`. Set the HTTPS origin for public deployments. |
| `POSTGRES_PASSWORD` | Bundled database | Password for the bundled PostgreSQL role. The stock files put it in the database URL. Use a generated hex value to avoid URL escaping. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | All deployments | Generate both for bundled RustFS. For external S3, use credentials issued by the storage service. |
| `S3_BUCKET` | External S3 and direct runtime | Bucket name. Bundled Compose defaults to `openagentinbox`. |
| `S3_ENDPOINT` | External-S3 Compose | Storage API origin. Bundled Compose supplies the internal RustFS endpoint. |
| `DATABASE_URL` | Direct runtime or custom deployment | PostgreSQL connection URL. The stock Compose files construct the URL for their bundled database. |

### Optional

| Variable | Default and purpose |
| --- | --- |
| `OAI_IMAGE` | Compose image reference. Defaults to `ghcr.io/nyrest/openagentinbox:latest`. |
| `WEB_BIND_ADDRESS` | Host address for the published Compose port. Defaults to `127.0.0.1`. |
| `WEB_PORT` | Host port for Compose. Defaults to `3000`. |
| `PORT` | Runtime HTTP port for custom deployments. Defaults to `3000`. The stock Compose files set the container port to `3000`. |
| `S3_BUCKET` | Override the bucket name when using bundled RustFS. |
| `S3_ENDPOINT` | For a direct runtime deployment, omit it to use the AWS SDK's regional endpoint. Set it for an S3-compatible endpoint. |
| `S3_REGION` | Defaults to `us-east-1`. Set it to the region expected by your external storage. |
| `S3_FORCE_PATH_STYLE` | Accepts `true` or `false`. Defaults to `true` with an explicit endpoint and `false` without one. |

## First-run administrator

Run `docker compose logs app` and open the latest setup link ending in `/welcome#token=…`. Keep the link and logs private. Creating the first administrator invalidates the setup tokens. For an alternate Compose file, use the same `-f` options for `logs` that you used for `up`.

Use the setup guide or **Providers** to connect and test mail services. In **Domains**, choose one mail service per domain, verify ownership, and create an inbox. Use the webhook URL shown for each provider when configuring that service. [Provider capabilities and setup links](provider-capabilities.md)

Cloudflare uses automatic setup only. Connect a scoped API token. An active zone visible to the linked account verifies the domain and its subdomains without an ownership TXT record. Review the proposed records and select **Set up with Cloudflare**. Email Routing and Email Sending create their records. DNS Read is sufficient for inspection. Resolve MX, SPF or CNAME conflicts in Cloudflare and confirm zone-wide plus addressing separately.

Domains using only Resend or Amazon SES use an ownership TXT record. If Cloudflare hosts their DNS, you can connect a separate Zone Read + DNS Edit token to apply reviewed changes. Choose manual setup to check the domain without changing vendor settings. Resend and SES still require credentials to read domain status. Check each required DNS record and complete any pending verification in the provider dashboard.

For an inbound domain, run the inbox test after DNS verification. A receive-only inbox shows a unique subject to copy into an email from another mailbox. A domain with both capabilities can send a test to itself. Only a matching inbound message through the linked service confirms reception. Changing credentials or switching services requires another test.

Manage sign-up policy and the webhook public URL in **Settings → System**. The webhook URL uses `BETTER_AUTH_URL` when no separate origin is set. Configure the embedding model and optional reranker in **Settings → AI Features** or the setup guide. Full-text search is available before you configure AI.

For organization invitations, copy the link and share it with the recipient. Existing users also receive an in-app notification. Platform administrators can generate password reset links in Settings and share them privately. These flows require no system sender.

## Reverse proxy and HTTPS

For a public deployment, terminate TLS at your reverse proxy and set `BETTER_AUTH_URL` to the exact public origin, for example `https://inbox.example.com`. A proxy on the Docker host can forward to `http://127.0.0.1:3000` with the default port mapping. Forward the original host and scheme and allow streaming responses on `/mcp`.

OpenAgentInbox automatically trusts `X-Forwarded-For` from loopback and private network peers. At the public edge, overwrite that header with the verified client address. If you use a chain of trusted proxies, have each proxy append its immediate peer. Keep the backend reachable only by trusted systems.

For private remote access with the default local origin, forward the port with `ssh -N -L 3000:127.0.0.1:3000 user@your-server` and open `http://localhost:3000` on your workstation.

## Use your own S3

Download [compose.external-s3.yaml](../compose.external-s3.yaml) alongside `.env` and pre-create a private bucket. Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` in `.env`. Set `S3_REGION` if your storage service expects a region other than `us-east-1`. Use the storage API endpoint, with the bucket name configured separately.

```sh
docker compose -f compose.external-s3.yaml up -d
```

Path-style requests put the bucket in the URL path. An explicit endpoint enables this style by default. Set `S3_FORCE_PATH_STYLE=false` if your service expects the bucket in the hostname.

Grant the equivalent of bucket-level `s3:ListBucket` for `HeadBucket` and object listings, plus `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, and `s3:AbortMultipartUpload` on the bucket's objects. This covers reads, writes, cleanup, and multipart uploads. At startup the app probes the bucket and attempts to create it only if the probe returns HTTP 404. A pre-created bucket avoids granting `s3:CreateBucket`. [AWS S3 operation permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)

- **Amazon S3** uses the regional S3 endpoint, for example `https://s3.us-west-2.amazonaws.com` with `S3_REGION=us-west-2` for a general purpose bucket in Oregon. [AWS endpoints](https://docs.aws.amazon.com/general/latest/gr/s3.html) · [AWS bucket addressing](https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html)
- **Cloudflare R2** uses `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` for a standard bucket and `S3_REGION=auto`. Use the jurisdiction-specific endpoint where applicable. Create S3 credentials with **Object Read & Write** scoped to your bucket. [R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/) · [R2 credentials and endpoints](https://developers.cloudflare.com/r2/api/tokens/)

If you're moving an existing deployment to another bucket, stop the app and any separate workers, copy the objects with their existing keys, and then switch the storage configuration.

## External PostgreSQL

Supply `DATABASE_URL` directly to the container in your own deployment configuration. The stock Compose files use their bundled database even if you add `DATABASE_URL` to `.env`. For a custom Compose deployment, set the service's `environment.DATABASE_URL` explicitly on `app` and on `worker` if split. Use a fresh database and a role that can apply schema migrations. Follow your database provider's TLS requirements.

The app applies migrations at startup. For BM25 and pgvector support, make `pg_search` and `vector` available before the first start. If the app role lacks extension creation privileges, ask the database administrator to enable the extensions. With plain PostgreSQL, full-text search uses `tsvector`. If embeddings are configured without pgvector, similarity ranking uses stored embedding arrays.

## Split or scale workers

Use the same app image for both roles. The entry point `bun apps/web/src/main.ts` defaults to `all` mode. Download [compose.workers.yaml](../compose.workers.yaml) alongside your base file. It runs `app` in `web` mode and adds a separate `worker` service.

```sh
docker compose -f compose.yaml -f compose.workers.yaml up -d --scale worker=3
```

For external storage, replace the base file with `compose.external-s3.yaml`. With bundled RustFS, leave the external endpoint, region, and path-style overrides unset so the web and worker services use the same storage. All replicas must share the database, bucket, and application secret. Rate limits are stored in PostgreSQL and MCP requests are stateless, so web replicas can serve requests without session affinity at the load balancer.

## Health checks

Run `docker compose ps -a` and `curl -fsS http://127.0.0.1:3000/api/health`, adjusting the host port if needed. For split workers or external S3, pass the same Compose files as at startup.

- HTTP `200` means the database query and bucket probe succeeded. HTTP `503` means at least one readiness check failed. The JSON `checks` object shows which one.
- The JSON `worker` field is `ok` when a worker has checked in within the last two minutes, or `missing` otherwise. A missing heartbeat leaves web readiness unchanged. The dashboard warns platform administrators.

## Backups and upgrades

Back up PostgreSQL with `pg_dump` or a managed snapshot. Back up the object bucket as well, since it holds original mail and attachments. For a consistent backup, stop the app and any separate workers while capturing both stores. Keep an encrypted backup of `.env` or your deployment secrets. The credential encryption key is derived from `BETTER_AUTH_SECRET` using HKDF. Restore with the same secret and preserve it across restarts and upgrades.

Before upgrading from a compatible release, read the release notes and back up both stores. Set `OAI_IMAGE` to the desired tag or digest, then run `docker compose pull` and `docker compose up -d` with your deployment's Compose files. The processes apply database migrations on startup. Check logs and health afterward. For a rollback that crosses a schema change, use the previous image with the corresponding backups.

## Troubleshooting

Start with `docker compose ps -a` and `docker compose logs --tail=100 app`. For a split deployment, also check `docker compose logs --tail=100 worker` with the same file options.

- **Startup failed.** The process logs JSON with the fields `event` (set to `startup_failed`), `mode`, and `error`. Invalid environment settings are listed by name under `Invalid server configuration:`. Missing Compose variables can fail before a container starts. Run `docker compose config --quiet` with your deployment's files to check interpolation.
- **Secret mismatch.** If the log says `BETTER_AUTH_SECRET does not match the secret this database was set up with`, restore the original secret for all containers. Stored provider credentials cannot be decrypted with a different secret.
- **Database unavailable.** Check the `db` logs and connection settings. For the bundled database, changing `POSTGRES_PASSWORD` after initialization requires changing the role's password in PostgreSQL as well.
- **Bucket unreachable.** Check the bucket name, endpoint, region, addressing style, and credentials. Confirm that the app can run `HeadBucket`. For bundled storage, check the `rustfs` and `rustfs-permissions` logs.
- **Missing worker.** If the dashboard says **Background jobs are paused**, check worker logs and confirm at least one worker is running against the web server's database. In combined mode, check the `app` logs. In split mode, check the override and worker replica count.
- **Setup link missing or unreachable.** Check app startup logs and confirm that the browser can reach the configured origin. The web process prints setup links while no platform administrator exists.
- **Image pull failed.** Check that the requested tag exists and that the registry lets this host pull it. To build locally, run the Compose command with `--build` from a source checkout.

## API and MCP access

Set `BETTER_AUTH_URL` before configuring clients. Use scoped API keys for `/api/v1` and `/mcp`, or have a platform administrator register an OAuth client in **API & MCP → OAuth 2.1**. Use the client's exact callback URL and choose the resource and permissions it needs. Configure the client with the issued client ID and authorization code flow with S256 PKCE.

Open `/api/docs` for interactive REST documentation or `/api/openapi.json` for the specification.

Use `GET /api/v1/search` or `messages_search` for ranked messages. Use `GET /api/v1/threads/search` or `threads_search` for one result per conversation. Each thread result contains the thread summary and the best hit’s `messageId`, `snippet` and `score`. Both searches accept `enhanced_search` and require `messages:read`. Reuse a cursor only with the same search operation and filters.

Attachment text can match a query. Reading extracted text in message details or search snippets also requires `attachments:read`. Without that scope, `extractedText` is null and snippets use only the sender, subject and message body.

See [MCP Events](mcp-events.md) for ChatGPT and dots callback setup, polling, POST streams and cursor recovery.
