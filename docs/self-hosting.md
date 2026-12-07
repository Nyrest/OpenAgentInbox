# Self-hosting OpenAgentInbox

The web and worker processes apply PostgreSQL migrations, bootstrap the initial administrator, and check object storage. The web app exposes Better Auth at `/api/auth/*` and readiness at `/api/health`. Each mail provider uses one webhook URL for the domains it serves. [Provider webhooks and capabilities](./provider-capabilities.md#backend-integration)

**Existing databases must be recreated for this version.** Back up the existing instance and use a fresh PostgreSQL database for the new schema.

## Run the included stack

Use Docker Engine with the Compose and Buildx plugins and an environment capable of building Linux containers. The Dockerfile uses the [BuildKit Dockerfile 1.20 frontend](https://docs.docker.com/reference/dockerfile/#copy---parents). Copy `.env.example` to `.env` in the repository root. Replace the sample values before starting the stack.

- Set `POSTGRES_PASSWORD` to a random password and put the same password in `DATABASE_URL`. Generate a hex password to avoid URL escaping. If you choose another format, percent-encode characters that have a special meaning in URLs.
- Set `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to credentials unique to this deployment. Compose passes them to RustFS and uses them to create `S3_BUCKET`.
- Generate independent random values for `APP_ENCRYPTION_KEY` and `BETTER_AUTH_SECRET`. Run the command below twice and use a different result for each variable.
- Set `ADMIN_EMAIL`, `ADMIN_NAME`, and a strong unique `ADMIN_PASSWORD` for the first startup.
- Set `BETTER_AUTH_URL` to the public origin. The example uses `http://localhost:3000`. Use the HTTPS origin when deploying behind a TLS reverse proxy.

```sh
openssl rand -hex 32
```

Store `APP_ENCRYPTION_KEY` with your deployment secrets and keep a secure backup. It protects WebUI-managed settings stored in the database and must remain the same across web and worker instances and database restores. Preserve the Better Auth secret across web instances. Keep `.env` out of version control.

```sh
docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 180
docker compose ps -a
curl -fsS http://localhost:3000/api/health
```

`db`, `rustfs`, and `web` should report `healthy`, and `worker` should remain `Up`. The `rustfs-permissions` and `bucket-init` jobs finish with `Exited (0)`. Compose keeps ParadeDB and RustFS data in separate named volumes. Back up both volumes before a storage image upgrade.

### Access a remote installation

The web app binds to the server's loopback address by default. For private access with the example `.env`, run this on your workstation and open `http://localhost:3000` there.

```sh
ssh -N -L 3000:127.0.0.1:3000 user@your-server
```

For public access, use a TLS reverse proxy and set `BETTER_AUTH_URL` to the exact HTTPS origin users open. A proxy running on the host can use `127.0.0.1:3000` as its upstream. Use `WEB_PORT` to change the host port if it is already in use, and set `BETTER_AUTH_URL` to match any change to the browser-facing address.

Set `AUTH_TRUSTED_PROXY_CIDRS` to the socket addresses or CIDR ranges of the reverse proxies that own your `X-Forwarded-For` chain. Each trusted proxy must append the immediate peer or overwrite the chain with the verified peer. The web server uses the first untrusted address when it reads the chain from right to left. Leave the setting empty for direct connections.

### Diagnose startup failures

```sh
docker compose ps -a
docker compose logs --tail=100 db rustfs rustfs-permissions bucket-init web worker
```

- If the build fails, run `docker buildx version` and `docker compose build web` to get the failing build step. The builder needs access to the image and package registries.
- If `db` is unhealthy or web and worker cannot connect, check the database logs and the credentials in `DATABASE_URL`. `POSTGRES_PASSWORD` initializes the role on a fresh volume. Changing it in `.env` after initialization requires changing the password in PostgreSQL too.
- If `bucket-init` exits with a nonzero code, check `rustfs` health and confirm that the `S3_*` values resolve to the expected endpoint, bucket, and credentials. Shell values take precedence over `.env` for those settings.
- If health succeeds on the server but the page is unreachable from your workstation, check the tunnel or proxy and the configured public origin.

## PostgreSQL

The bundled database uses ParadeDB. Inside Compose its connection hostname is `db`. Web and worker read the connection string exclusively from `DATABASE_URL`.

```dotenv
DATABASE_URL=postgresql://openagentinbox:<encoded-password>@db:5432/openagentinbox
```

For a managed PostgreSQL service, set the same variable to the managed endpoint and apply the service's TLS settings. Supply a database role with permission to create the application's tables and indexes. Migrations attempt to enable `pg_search` and `vector` when available and retain PostgreSQL `tsvector` support if they are unavailable. For additional operations guidance, see [ParadeDB's official image](https://hub.docker.com/r/paradedb/paradedb/).

To apply migrations from a Bun checkout, set `DATABASE_URL` to an endpoint the host can reach, then run `bun run db:migrate`. The default Compose database listens on its internal network. To run the migration command against the bundled database, use `docker compose exec web bun run db:migrate`. Back up PostgreSQL before upgrades and retain the encryption key for restores.

## S3-compatible object storage

The default RustFS configuration uses the following server environment. Compose creates the bucket before web and worker start. RustFS listens only on the Compose network by default. If an operator needs the console, add a loopback-only port mapping such as `127.0.0.1:9001:9001` to the `rustfs` service in `docker-compose.override.yml`.

```dotenv
S3_ENDPOINT=http://rustfs:9000
S3_REGION=us-east-1
S3_BUCKET=openagentinbox-attachments
S3_ACCESS_KEY_ID=<access-key>
S3_SECRET_ACCESS_KEY=<secret-key>
S3_FORCE_PATH_STYLE=true
```

With an external storage service, provision the bucket and set `S3_ENDPOINT` to the service URL. In the included Compose stack, an unset endpoint defaults to bundled RustFS. When running web and worker directly against AWS S3, you can omit `S3_ENDPOINT` and set `S3_REGION` to the bucket region. Set `S3_FORCE_PATH_STYLE` according to how the endpoint addresses buckets. Grant bucket-readiness access and object upload, download, delete, and multipart upload permissions for the application bucket. The worker also needs to list objects under `incoming/` and `cache/avatars/` and delete expired objects in batches. Keep the storage bucket with PostgreSQL when backing up the instance. See the [RustFS Docker deployment guide](https://docs.rustfs.com/en/installation/container/docker).

Enhanced Avatar is enabled by default. Platform administrators can change it under **Settings → System**. The web server uses SHA-256 email fingerprints for avatar lookups at Gravatar and Libravatar. Browsers can keep images for up to one day and lookup misses for up to 30 minutes.

The application stores disposable cache objects under `cache/`, grouped by type. Enhanced Avatar images expire after seven days under `cache/avatars/images/`, and lookup misses expire after six hours under `cache/avatars/misses/`. Reads enforce expiration and the worker deletes expired objects during hourly sweeps. You can clear `cache/` to rebuild it on demand and omit it from backups. For a versioned bucket, configure lifecycle expiration of noncurrent cache versions under `cache/`.

The worker deletes temporary inbound staging objects after 24 hours. If the bucket uses versioning, configure expiration of noncurrent versions and abandoned multipart uploads for the `incoming/` prefix. The worker prunes completed and failed jobs after 30 days once their dependent work is settled, and dispatched events after 90 days once all webhook deliveries are terminal. Recent events and events still waiting for dispatch remain available through the event API. Send idempotency receipts and delivery records are kept separately.

To check storage readiness, use `/api/health` on the web app. If it returns `503`, check the database and storage containers, confirm the bucket initialization completed, and confirm that the credentials can access the bucket.

## Administrator and provider setup

Web and worker both run migrations and the administrator bootstrap during startup. On a fresh database, bootstrap creates the platform administrator and an initial organization. Subsequent starts preserve the existing account and organization. To change the account password after bootstrap, use the account flow. Changing `ADMIN_PASSWORD` in the environment alone leaves the existing credentials in place.

Invitation and authentication email use the platform setup provider in the bootstrap organization. Set `AUTH_MAIL_FROM` to an address that provider authorizes. Managers can send or retry a pending invitation from Settings. The recipient's link expires after 48 hours and can be redeemed once. Invited users can create an account even when `AUTH_ALLOW_SIGNUP` is disabled.

Self-service email signup defaults to disabled. Set `AUTH_ALLOW_SIGNUP=true` if you want to permit it. Use `AUTH_ENABLE_TWO_FACTOR=true` or `AUTH_ENABLE_PASSKEY=true` to expose the corresponding Better Auth endpoints. Passkeys on a public deployment require an HTTPS origin.

Optional environment settings take precedence over saved fields and lock them in the app. `MAIL_PROVIDER` selects `cloudflare`, `resend`, or `ses` for the mail setup step. Setup creates a single connection in the initial administrator's workspace. Assign its receiving or sending capability to the domains it serves, then create inboxes on verified domains. Set `EMBEDDING_PROVIDER` and `RERANKER_PROVIDER` to configure AI search during setup. [Environment example](../.env.example)

Configure the vendor to call `https://inbox.example.com/webhooks/providers/<providerId>` using the public instance origin. The app uses `PUBLIC_URL`, then the saved public URL, then `BETTER_AUTH_URL`. When a provider supports receiving and delivery events, use the same URL for both.

Enhanced search activates when setup or an administrator enables an embedding model. The runtime applies `EMBEDDING_*` and `RERANKER_*` overrides to saved search configurations. Set `EMBEDDING_DIMENSIONS` to configure the vector length explicitly. Setup can detect the dimension from a test embedding when the field is blank. Set the corresponding `*_BASE_URL` when supplying an API key through the environment. An embedding model, endpoint, or dimension change triggers a new index build.

Organization invitations can be created and redeemed by a session with a verified matching email address.

## Public API, MCP, and webhooks

The public REST API is at `/api/v1`. Use an organization key with `X-API-Key` or `Authorization: Bearer` for a key with the `oai_` prefix. The MCP endpoint uses stateless Streamable HTTP with JSON responses and accepts event tool calls with slash or underscore names.

### Register an OAuth client

1. Set `BETTER_AUTH_URL` to the external origin before configuring clients, for example `https://inbox.example.com`.
2. Sign in as a platform administrator. Open **API & MCP → OAuth 2.1 → Registered clients → Create**.
3. Enter the name and exact callback URL from the client. Choose **MCP Server** or **Public REST API** and the permissions the client may request.
4. Copy the client ID from the registered client. In the client configuration, use that ID, the same callback URL, and the resource URL ending in `/mcp` or `/api/v1` as selected. The registration uses authorization code with S256 PKCE and token endpoint authentication method `none`.
5. Start authorization in the client, sign in and approve the requested permissions. Clients that request refresh tokens can include `offline_access`. Users can revoke their grants from **API & MCP → OAuth 2.1**.

The OpenAPI 3.1 document is at `/api/openapi.json`. The browser loading `/api/docs` needs access to jsDelivr for the pinned Scalar module. REST idempotency records expire after 24 hours. Attachment uploads using `Idempotency-Key` also require a SHA-256 `Content-Digest` header. The transport applies its per-credential rate limit within each web process.

Webhook destinations must resolve to public addresses. The worker revalidates and pins the destination at connection time, signs metadata with Standard Webhooks, and retries transient delivery failures. Consumers can deduplicate on `webhook-id` and retrieve message bodies and attachments with an authorized API or MCP request.

## Development checks

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run i18n:check
bun run skills:check
bun run build
docker compose --env-file .env.example config --no-env-resolution --quiet
```

The automated integration suite uses PGlite and in-memory attachment storage. For local development with real services, set `DATABASE_URL` and `S3_ENDPOINT` to addresses reachable from the host and run `bun run dev`.
