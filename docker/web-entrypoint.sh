#!/bin/sh
# Start the Next.js pages server. /api, migrations and database maintenance
# live in the API server image (docker/server-entrypoint.sh).
set -eu

node /app/validate-env.mjs
echo "[web] Starting Next.js on :${PORT:-3000}…"
exec node apps/web/server.js
