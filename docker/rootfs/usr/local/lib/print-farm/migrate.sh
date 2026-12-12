#!/bin/bash
# s6-rc oneshot "migrate": back up the database before a new image changes it,
# apply pending SQLite migrations, then settle the admin password (or print
# the first-run setup code). web and worker start only after this succeeds; a
# failure stops the container (S6_BEHAVIOUR_IF_STAGE2_FAILS=2).
PF_COMPONENT=migrate
# shellcheck source=common.sh
. /usr/local/lib/print-farm/common.sh

# ── Backup before an update ───────────────────────────────────────────────────
# A new image may migrate the database. Before it does, snapshot the database
# as it was (VACUUM INTO: consistent, compact), so `print-farm restore` can
# always go back. The five newest are kept.
version=$(head -n1 /etc/print-farm/version 2>/dev/null || echo unknown)
previous=$(cat "$DATA_DIR/.image-version" 2>/dev/null || true)
if [ -n "$previous" ] && [ "$previous" != "$version" ] && [ -s "$DB_FILE" ]; then
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  file="$BACKUP_DIR/before-update-$stamp.sqlite"
  snap="$DB_DIR/.before-update-$$.sqlite"
  log "New image ($previous → $version): backing up the database to $file"
  rm -f "$snap"
  if sqlite_js "db.query('VACUUM INTO ?').run(process.env.SNAP); db.close();" "SNAP=$snap"; then
    root_keep "$snap" "$file" || die "The backup before the update wasn't a plain file, so nothing was migrated."
    find "$BACKUP_DIR" -maxdepth 1 -name 'before-update-*.sqlite' | sort -r | tail -n +6 | xargs -r rm -f
  else
    rm -f "$snap"
    die "The backup before the update failed, so nothing was migrated. The previous image still works with this data."
  fi
fi

log "Applying database migrations…"
(
  e=(PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp NODE_ENV=production LANG=C.UTF-8 "DATABASE_PATH=$DB_FILE")
  cd /app
  exec_with_env e s6-setuidgid "$STORAGE_USER" bun packages/db/src/cli.ts packages/db/migrations
)
printf '%s' "$version" > "$DATA_DIR/.image-version"

# ── Admin password ────────────────────────────────────────────────────────────
# The owner's lives in the database (AppSetting "adminPassword"), unless the
# environment sets one. Not set anywhere yet: whoever opens the shop first
# creates it, but only with this one-time code, shown here (docker logs) and
# nowhere else.
claimed=$(sqlite_js "
  const row = db.query(\"SELECT count(*) AS n FROM AppSetting WHERE key = 'adminPassword'\").get();
  console.log(row.n); db.close();")
if [ "$claimed" = 0 ] && [ -z "$(admin_password_hash)" ]; then
  if [ ! -s "$SECRETS_DIR/setup-code" ]; then
    code=$(openssl rand -hex 4 | tr a-f A-F)
    printf '%s-%s' "${code:0:4}" "${code:4:4}" > "$SECRETS_DIR/setup-code"
    chmod 0600 "$SECRETS_DIR/setup-code"
  fi
  where=$(conf APP_ORIGIN "http://<this computer>:7654")
  log "──────────────────────────────────────────────────────────────"
  log " Welcome! Open $where/admin to set up the shop."
  log " First-run setup code: $(<"$SECRETS_DIR/setup-code")"
  log "──────────────────────────────────────────────────────────────"
else
  rm -f "$SECRETS_DIR/setup-code"
fi
log "Database ready"
