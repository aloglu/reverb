# syntax=docker/dockerfile:1

FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

RUN npm ci

COPY packages/ packages/
COPY apps/ apps/

RUN npm run build
RUN find packages apps -path '*/dist/*' -name '*.test.*' -delete
RUN npm prune --omit=dev

FROM node:24-alpine AS runner
WORKDIR /app

# su-exec: start as root only to fix the data folder owner, then run as node.
RUN apk add --no-cache su-exec

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/apps/web/dist ./apps/web/dist

# `reverb` command inside the container (e.g. `reverb backup`, `reverb recover-admin`)
COPY --chmod=755 scripts/reverb-cli.sh /usr/local/bin/reverb
COPY --chmod=755 scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN mkdir -p /data && chown -R node:node /app /data

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD sh -c 'wget -qO /dev/null http://127.0.0.1:${PORT:-3000}/api/health' || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "apps/server/dist/index.js"]
