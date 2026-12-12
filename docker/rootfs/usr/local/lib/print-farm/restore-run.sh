#!/bin/bash
# The restore service: carries out a database restore asked for in admin →
# Settings → Backup. The web (unprivileged) can't replace the database under
# itself, so it leaves the uploaded snapshot in $DB_DIR/restore/database.sqlite
# and writes $DB_DIR/restore/request; this (root) notices, runs restore-db.sh
# and reports in status.json, which the admin page reads after the restart.
PF_COMPONENT=restore
# shellcheck source=common.sh
. /usr/local/lib/print-farm/common.sh

dir=$DB_DIR/restore
status() {
  # Written in the root-only stage, then renamed in: never through a path in
  # the storage user's folder that it could have pointed somewhere else.
  local tmp=$STAGE_DIR/status-$$.json
  printf '{"state":"%s","at":"%s","message":"%s"}\n' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" > "$tmp"
  chmod 0644 "$tmp"
  mv -T "$tmp" "$dir/status.json"
}

install -d -m 0711 -o root -g root "$STAGE_DIR"
install -d -m 0700 -o "$STORAGE_UID" -g "$STORAGE_GID" "$dir"
# A snapshot left by a download that never finished.
find "$dir" -maxdepth 1 -name 'snapshot-*.sqlite' -mmin +360 -delete 2>/dev/null || true

while sleep 2; do
  [ -e "$dir/request" ] || continue
  rm -f "$dir/request"
  # Copied by the storage user into a root-owned file: whatever it left there
  # (even a link) is only ever read with its own rights.
  incoming="$STAGE_DIR/incoming-$$.sqlite"
  rm -f "$incoming"
  if ! ( umask 077; s6-setuidgid "$STORAGE_USER" cat "$dir/database.sqlite" ) > "$incoming"; then
    rm -f "$incoming" "$dir/database.sqlite"
    status failed "The uploaded database wasn't there."
    continue
  fi
  rm -f "$dir/database.sqlite"
  status running "Restoring the database…"
  log "Database restore asked for in admin"
  if "$LIB_DIR/restore-db.sh" "$incoming"; then
    status done "The database was restored."
  else
    rc=$?
    rm -f "$incoming"
    if [ "$rc" = 65 ]; then
      status failed "That file isn't a usable database from this shop; nothing was changed."
    else
      status failed "The restore didn't finish; see the container's log."
    fi
  fi
done
