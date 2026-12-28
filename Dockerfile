# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json turbo.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/client-core/package.json packages/client-core/
COPY packages/ui/package.json packages/ui/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile --filter @bots/server... --filter @bots/web...

COPY packages packages
COPY apps/server apps/server
COPY apps/web apps/web

RUN pnpm --filter @bots/server... build && pnpm --filter @bots/web... build

FROM node:22-bookworm-slim AS server
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/

RUN pnpm install --frozen-lockfile --prod --filter @bots/server...

COPY --from=builder /app/packages/protocol/dist packages/protocol/dist
COPY --from=builder /app/apps/server/dist apps/server/dist
COPY --from=builder /app/apps/server/drizzle apps/server/drizzle

RUN mkdir -p /app/data/attachments
EXPOSE 3000

CMD ["sh", "-c", "node apps/server/dist/db/migrate.js && exec node apps/server/dist/index.js"]

FROM caddy:2-alpine AS web
COPY infra/deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=builder /app/apps/web/dist /srv/web
EXPOSE 80 443
