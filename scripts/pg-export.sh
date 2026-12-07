#!/usr/bin/env bash
# One-time: dump the Postgres-era application tables as JSON for
# packages/db's pg-import (the SQLite cut-over, see docs/DATABASE.md).
#
#   scripts/pg-export.sh <outDir> [container]
#
# Reads from the given container, else the running `postgres` container of the
# `print` compose project, found by label so it works whichever
# docker-compose.yml is checked out. The container's POSTGRES_USER/POSTGRES_DB
# select the database. Stop web and worker first so nothing writes meanwhile.
set -euo pipefail

out="${1:?usage: scripts/pg-export.sh <outDir>}"
project="${COMPOSE_PROJECT_NAME:-print}"
container="${2:-}"
[ -n "$container" ] || container="$(docker ps -q \
  --filter "label=com.docker.compose.project=${project}" \
  --filter "label=com.docker.compose.service=postgres")"
[ -n "$container" ] || { echo "no running postgres container in project ${project}" >&2; exit 1; }

mkdir -p "$out"
chmod 0700 "$out"
for table in UploadedModel SliceResult Quotation QuotationItem StatusHistory QuotationCounter AppSetting SlicerProfileUpload; do
  docker exec -i "$container" sh -c 'psql -X -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
    >"$out/$table.json" <<SQL
SELECT coalesce(json_agg(t), '[]'::json) FROM "$table" t;
SQL
  printf '%-20s %s rows\n' "$table" "$(docker exec -i "$container" sh -c 'psql -X -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' <<<"SELECT count(*) FROM \"$table\";")"
done
echo "exported to $out"
