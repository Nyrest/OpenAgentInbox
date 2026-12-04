# syntax=docker/dockerfile:1.20
FROM oven/bun:1.4.4 AS workspace
WORKDIR /app
COPY package.json bun.lock ./
COPY --parents apps/*/package.json packages/*/package.json skills/package.json ./

FROM workspace AS build
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM workspace AS production-deps
RUN bun install --frozen-lockfile --production --omit peer

FROM oven/bun:1.4.4-distroless AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
# Bun uses /bin/sh to run workspace scripts.
COPY --from=workspace /bin/dash /bin/sh
COPY --from=production-deps /app ./
COPY --parents apps/web/src/ apps/worker/src/ packages/*/src/ \
    packages/db/migrations/*.sql packages/db/migrations/meta/_journal.json ./
COPY --from=build /app/apps/web/dist/ ./apps/web/dist/
USER 65532:65532
EXPOSE 3000
ENTRYPOINT []
CMD ["bun", "run", "--filter", "@openagentinbox/web", "start"]
