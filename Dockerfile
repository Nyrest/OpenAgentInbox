FROM oven/bun:1.4.4 AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun run build

FROM oven/bun:1.4.4 AS production-deps
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4 AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=production-deps --chown=bun:bun /app /app
COPY --from=build --chown=bun:bun /app/apps/web/dist /app/apps/web/dist
USER bun
EXPOSE 3000
CMD ["bun", "run", "--filter", "@openagentinbox/web", "start"]
