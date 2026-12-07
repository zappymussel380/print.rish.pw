#!/bin/sh
# Modes of the server image. All of them use the SQLite file on the shared
# /data/db volume.
#   api            the API server (default for the runner target)
#   migrate        apply pending migrations, then exit
#   backup         consistent snapshot of the live database to stdout
#   restore        replace the database with a backup read from stdin
#   seed-settings  self-host installer: write the shop's initial settings
#   pg-import DIR  one-time import of a Postgres export (scripts/pg-export.sh)
set -eu

mode="${1:-api}"
db="${DATABASE_PATH:-/data/db/print.sqlite}"
cd /app

case "$mode" in
  migrate)
    echo "[migrate] Applying database migrations…"
    bun packages/db/src/cli.ts packages/db/migrations
    echo "[migrate] Database ready"
    ;;

  backup)
    # VACUUM INTO reads under a single transaction, so the API and worker may
    # keep running while it copies.
    snap="$(dirname "$db")/.backup-$$.sqlite"
    trap 'rm -f "$snap"' EXIT
    DB="$db" SNAP="$snap" bun -e '
      const { Database } = require("bun:sqlite");
      const d = new Database(process.env.DB);
      d.exec("PRAGMA busy_timeout = 10000");
      d.query("VACUUM INTO ?").run(process.env.SNAP);
      d.close();'
    cat "$snap"
    ;;

  restore)
    # The API, web and worker must be stopped first (update.sh prints the full
    # command).
    incoming="$(dirname "$db")/.restore-$$.sqlite"
    cat > "$incoming"
    DB="$incoming" bun -e '
      const { Database } = require("bun:sqlite");
      const d = new Database(process.env.DB, { readonly: true });
      const row = d.query("PRAGMA integrity_check").get();
      if (Object.values(row ?? {})[0] !== "ok") { console.error("backup failed integrity_check"); process.exit(65); }' \
      || { rm -f "$incoming"; exit 65; }
    rm -f "$db-wal" "$db-shm"
    mv "$incoming" "$db"
    echo "[restore] Database replaced from backup" >&2
    ;;

  seed-settings)
    shift
    exec bun apps/server/scripts/seed-settings.mjs "$@"
    ;;

  pg-import)
    shift
    exec bun packages/db/src/pg-import-cli.ts "$@"
    ;;

  api)
    bun apps/server/scripts/validate-env.mjs
    # Existing named/bind volumes may predate private per-job staging. The API
    # owns durable files; the untrusted slicer never receives direct vault
    # access.
    mkdir -p /data/uploads/thumbs /data/uploads/tmp /data/pdfs
    chgrp 1001 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs
    chmod 0700 /data/uploads /data/uploads/thumbs /data/uploads/tmp /data/pdfs
    find /data/uploads -maxdepth 1 -type f -exec chgrp 1001 {} + -exec chmod 0600 {} +
    find /data/uploads/thumbs -maxdepth 1 -type f -exec chgrp 1001 {} + -exec chmod 0600 {} +
    echo "[api] Starting the API server on :${PORT:-3001}…"
    exec bun apps/server/index.ts
    ;;

  *)
    echo "Unknown entrypoint mode: $mode" >&2
    exit 64
    ;;
esac
