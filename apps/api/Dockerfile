# syntax=docker/dockerfile:1
# Build context is the repo root (see docker-compose.yml).
FROM node:24-alpine AS build
RUN corepack enable && corepack prepare pnpm@12.28.0 --activate
WORKDIR /app
# Manifests first: the pnpm install layer stays cached when only source
# code changes, so rebuilds after `git pull` on the demo server are fast.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @ota/contracts build \
 && pnpm --filter @ota/api build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
USER node
WORKDIR /app/apps/api
EXPOSE 3001
CMD ["node", "dist/index.js"]
