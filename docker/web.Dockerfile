# Next.js web container. The Dockerfile also provides a separate short-lived
# migration target that applies the SQLite schema before web and worker start.
# The database is Node's built-in node:sqlite, so neither image carries a
# database driver or client package.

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
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter "@print/web..."

# ---------- build: next standalone + the bundled migrator ----------
FROM deps AS build
COPY packages ./packages
COPY apps/web ./apps/web
RUN pnpm --filter @print/web build \
    && pnpm --filter @print/db build:cli

# ---------- tools: one-off helpers for the self-host installer ----------
# Hashes the admin password with the lockfile's own bcryptjs — the library the
# login route verifies with (Next bundles it, so the runner has no copy to
# import). Built on demand by install.sh and removed after use; never deployed.
FROM deps AS tools
COPY apps/web/scripts/hash-password.mjs apps/web/scripts/hash-password.mjs
USER node
ENTRYPOINT ["node", "apps/web/scripts/hash-password.mjs"]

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
RUN chmod +x /usr/local/bin/web-entrypoint.sh

# ---------- one-shot migration image ----------
# One bundled file plus the .sql migrations. Whichever container first mounts
# the empty db volume initialises it from /data/db above, owned by nextjs.
FROM runtime-base AS migrate
ENV NODE_ENV=production
COPY --from=build /app/packages/db/dist/migrate.mjs /app/migrate.mjs
# One-time Postgres → SQLite import, used by update.sh / install.sh on installs
# that predate SQLite (see docs/DATABASE.md).
COPY --from=build /app/packages/db/dist/pg-import.mjs /app/pg-import.mjs
COPY packages/db/migrations /app/migrations
COPY apps/web/scripts/seed-settings.mjs /app/seed-settings.mjs
USER nextjs
ENTRYPOINT ["/usr/local/bin/web-entrypoint.sh"]

# ---------- public web runner: minimal standalone image ----------
FROM runtime-base AS runner
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Next standalone bundle (monorepo layout: server.js lives at apps/web/server.js).
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public
COPY apps/web/scripts/validate-env.mjs /app/validate-env.mjs

# Pre-create the data dirs owned by the runtime user. Docker initialises the
# empty named volumes from these paths, so the mounted volumes inherit nextjs
# ownership (otherwise they default to root and uploads fail with EACCES).
RUN mkdir -p /data/uploads/thumbs /data/uploads/tmp /data/pdfs /data/db \
    && chown -R nextjs:nextjs /data \
    && chmod 0700 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs /data/db

USER nextjs
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/web-entrypoint.sh"]
