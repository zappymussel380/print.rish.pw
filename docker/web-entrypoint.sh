#!/bin/sh
# Run either the short-lived migration task or the web process. Both use the
# SQLite file on the shared /data/db volume.
set -eu

mode="${1:-web}"

if [ "$mode" = "migrate" ]; then
  echo "[migrate] Applying database migrations…"
  node /app/migrate.mjs /app/migrations
  echo "[migrate] Database ready"
  exit 0
fi

if [ "$mode" = "backup" ]; then
  # A consistent snapshot of the live database, written to stdout. VACUUM INTO
  # reads under a single transaction, so web and worker may keep running.
  db="${DATABASE_PATH:-/data/db/print.sqlite}"
  snap="$(dirname "$db")/.backup-$$.sqlite"
  trap 'rm -f "$snap"' EXIT
  node -e 'const d=new (require("node:sqlite").DatabaseSync)(process.argv[1]);d.exec("PRAGMA busy_timeout=10000");d.prepare("VACUUM INTO ?").run(process.argv[2]);d.close()' "$db" "$snap"
  cat "$snap"
  exit 0
fi

if [ "$mode" = "restore" ]; then
  # Replace the database with a backup read from stdin. Web and worker must be
  # stopped first (update.sh prints the full command).
  db="${DATABASE_PATH:-/data/db/print.sqlite}"
  incoming="$(dirname "$db")/.restore-$$.sqlite"
  cat > "$incoming"
  node -e 'const d=new (require("node:sqlite").DatabaseSync)(process.argv[1],{readOnly:true});const r=d.prepare("PRAGMA integrity_check").get();if(Object.values(r)[0]!=="ok"){console.error("backup failed integrity_check");process.exit(65)}' "$incoming" \
    || { rm -f "$incoming"; exit 65; }
  rm -f "$db-wal" "$db-shm"
  mv "$incoming" "$db"
  echo "[restore] Database replaced from backup" >&2
  exit 0
fi

if [ "$mode" = "seed-settings" ]; then
  # Self-host installer only: write the shop's initial settings (stdin JSON).
  shift
  exec node /app/seed-settings.mjs "$@"
fi

if [ "$mode" != "web" ]; then
  echo "Unknown entrypoint mode: $mode" >&2
  exit 64
fi

node /app/validate-env.mjs

# Existing named/bind volumes may predate private per-job staging. The web owns
# durable files; the untrusted slicer never receives direct vault access.
mkdir -p /data/uploads/thumbs /data/uploads/tmp /data/pdfs
chgrp 1001 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs
chmod 0700 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs
find /data/uploads -maxdepth 1 -type f -exec chgrp 1001 {} + -exec chmod 0600 {} +
find /data/uploads/thumbs -maxdepth 1 -type f -exec chgrp 1001 {} + -exec chmod 0600 {} +

echo "[web] Starting Next.js on :${PORT:-3000}…"
exec node apps/web/server.js
