#!/bin/bash
# restore-db.sh FILE — put a database snapshot in place of the live one.
# Used by `print-farm restore` and by the restore service (an admin restore
# from Settings → Backup). FILE must be a root-owned plain file in $STAGE_DIR
# (root-only, on the same filesystem: the last step is a rename). Checks it, pauses web and worker, keeps the database it
# replaces in $BACKUP_DIR, puts FILE in place, migrates it and starts every
# service again. Exit 65: FILE isn't a usable database, and nothing changed.
PF_COMPONENT=${PF_COMPONENT:-restore}
# shellcheck source=common.sh
. /usr/local/lib/print-farm/common.sh

incoming=${1:?restore-db.sh needs the snapshot to restore}
[ "$(dirname "$incoming")" = "$STAGE_DIR" ] && [ -f "$incoming" ] && [ ! -L "$incoming" ] || die "restore-db.sh: $incoming isn't a staged snapshot"
[ -s "$incoming" ] || { log "The snapshot is empty; nothing was changed."; exit 65; }
# Readable by the storage user for the check; it can't touch the folder.
chown -h "$STORAGE_UID:$STORAGE_GID" "$incoming"
chmod 0600 "$incoming"
# Opened read-only, as the storage user, never as root.
if ! sqlite_js "
  db.close();
  const d = new Database(process.env.IN, { readonly: true });
  const row = d.query('PRAGMA integrity_check').get();
  if (Object.values(row ?? {})[0] !== 'ok') { console.error('The snapshot failed its integrity check'); process.exit(65); }
  const t = d.query(\"SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('AppSetting', 'Quotation')\").get();
  if (t.n !== 2) { console.error('The snapshot is not a print-farm database'); process.exit(65); }
  d.close();" "IN=$incoming"; then
  log "That file is not a usable print-farm database; nothing was changed."
  exit 65
fi

log "Pausing web and worker…"
s6-rc -d change web worker
status=0
# Keep the database being replaced, just in case. The ten newest are kept.
if [ -s "$DB_FILE" ]; then
  keep="$BACKUP_DIR/before-restore-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
  rm -f "$DB_DIR/.keep-$$.sqlite"
  if sqlite_js "db.query('VACUUM INTO ?').run(process.env.SNAP); db.close();" "SNAP=$DB_DIR/.keep-$$.sqlite" \
    && root_keep "$DB_DIR/.keep-$$.sqlite" "$keep"; then
    log "The replaced database is kept in $keep"
    find "$BACKUP_DIR" -maxdepth 1 -name 'before-restore-*.sqlite' | sort -r | tail -n +11 | xargs -r rm -f
  else
    rm -f "$DB_DIR/.keep-$$.sqlite"
    log "Couldn't keep a copy of the current database, so nothing was changed."
    s6-rc -u change user
    exit 1
  fi
fi
rm -f "$DB_FILE-wal" "$DB_FILE-shm"
mv -T "$incoming" "$DB_FILE"
log "Restored; applying migrations…"
"$LIB_DIR/migrate.sh" || status=$?
log "Starting the services again…"
# The whole bundle: bringing web down also stopped the settings watcher.
s6-rc -u change user
exit "$status"
