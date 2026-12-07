# Next.js web container: the pages only. /api is served by the Bun API server
# (docker/server.Dockerfile), which also carries the migrate target. Pages read
# the SQLite database through Node's built-in node:sqlite.

FROM node:24-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable && corepack prepare pnpm@11.12.0 --activate
WORKDIR /app

# ---------- deps: install with the lockfile, manifests only for caching ----------
FROM base AS deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/geometry/package.json packages/geometry/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter "@print/web..."

# ---------- build: next standalone ----------
FROM deps AS build
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
# The build context keeps the checkout's file modes (0600 under umask 077);
# make everything the runner copies readable by its non-root user.
RUN pnpm --filter @print/web build \
    && chmod -R a+rX,go-w apps/web/public apps/web/.next

# ---------- runtime base: no build/package-manager tooling ----------
FROM base AS runtime-base
# npm/Corepack/pnpm are build-time tools only. Removing them from the runtime
# image eliminates their archive/config parsers and associated advisory surface;
# web and migration modes invoke node directly.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /root/.cache/node/corepack /opt/yarn-v1.22.22 \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && groupadd -g 1001 nextjs \
    && useradd -m -u 1001 -g 1001 nextjs \
    && mkdir -p /data/db \
    && chown nextjs:nextjs /data/db \
    && chmod 0700 /data/db
COPY docker/web-entrypoint.sh /usr/local/bin/web-entrypoint.sh
RUN chmod 0755 /usr/local/bin/web-entrypoint.sh

# ---------- public web runner: minimal standalone image ----------
FROM runtime-base AS runner
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Next standalone bundle (monorepo layout: server.js lives at apps/web/server.js).
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public
COPY --chmod=0644 apps/server/scripts/validate-env.mjs /app/validate-env.mjs


USER nextjs
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/web-entrypoint.sh"]
