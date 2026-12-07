# API server (Bun) — every /api route — plus the short-lived targets that share
# its dependency tree: `migrate` (schema migrations, backup/restore, settings
# seeding, the one-time Postgres import) and `tools` (admin password hashing
# for the self-host installer). Bun runs the TypeScript sources directly; there
# is no build step. The database is bun:sqlite, built into the runtime.

# ---------- deps: production dependency tree, installed by pnpm ----------
FROM node:24-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS deps
RUN corepack enable && corepack prepare pnpm@11.12.0 --activate
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/geometry/package.json packages/geometry/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --prod --filter "@print/server..."
COPY packages ./packages
COPY apps/server ./apps/server
# Tests and their fixtures never ship.
RUN find packages apps -path '*/node_modules' -prune -o -type f \
        \( -name '*.test.ts' -o -name '*.test.tsx' \) -print0 | xargs -0 rm -f \
    && rm -rf apps/server/test packages/*/fixtures \
    # The build context keeps the checkout's file modes; a checkout made under
    # umask 077 would leave sources the runtime user cannot read.
    && chmod -R a+rX,go-w /app

# ---------- runtime base ----------
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS runtime-base
ENV NODE_ENV=production
RUN groupadd -g 1001 app \
    && useradd -m -u 1001 -g 1001 app \
    && mkdir -p /data/uploads/thumbs /data/uploads/tmp /data/pdfs /data/db \
    && chown -R app:app /data \
    && chmod 0700 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs /data/db
WORKDIR /app
COPY --from=deps /app /app
COPY docker/server-entrypoint.sh /usr/local/bin/server-entrypoint.sh
RUN chmod 0755 /usr/local/bin/server-entrypoint.sh

# ---------- one-shot migration / maintenance image ----------
# Whichever container first mounts the empty db volume initialises it from
# /data/db above, owned by uid 1001.
FROM runtime-base AS migrate
USER app
ENTRYPOINT ["/usr/local/bin/server-entrypoint.sh"]
CMD ["migrate"]

# ---------- tools: one-off helpers for the self-host installer ----------
# Hashes the admin password with Bun.password, the same implementation the
# login route verifies with. Built on demand by install.sh, never deployed.
FROM runtime-base AS tools
USER app
ENTRYPOINT ["bun", "/app/apps/server/scripts/hash-password.mjs"]

# ---------- API server ----------
FROM runtime-base AS runner
ENV PORT=3001
USER app
EXPOSE 3001
ENTRYPOINT ["/usr/local/bin/server-entrypoint.sh"]
CMD ["api"]
