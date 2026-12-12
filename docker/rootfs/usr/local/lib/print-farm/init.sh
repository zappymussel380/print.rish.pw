#!/bin/bash
# First step of every boot (s6-rc oneshot "init"), as root, before any other
# service starts: lock down the environment snapshot, create and own the data
# directories, generate first-boot secrets, and render the nginx configuration.
PF_COMPONENT=init
# shellcheck source=common.sh
. /usr/local/lib/print-farm/common.sh

# ── Environment snapshot ──────────────────────────────────────────────────────
# s6-overlay writes every container variable (integration API keys among them)
# to world-readable files. Only root may read them: the web gets an explicit
# allowlist from its run script, and the untrusted slicer uids get nothing.
chmod 0700 "$CONTAINER_ENV"

# ── Data directories ──────────────────────────────────────────────────────────
install -d -m 0755 -o root -g root "$DATA_DIR"
install -d -m 0700 -o root -g root "$SECRETS_DIR"
install -d -m 0755 -o root -g root "$PRINTER_DIR" "$RUN_DIR"
install -d -m 0700 -o www-data -g www-data /run/nginx
# The SQLite database (WAL): one file the web (storage user) and the worker
# (root orchestrator) share. Never on a network filesystem.
install -d -m 0700 -o "$STORAGE_UID" -g "$STORAGE_GID" "$DB_DIR"
if [ -n "$(find "$DB_DIR" \( ! -user "$STORAGE_UID" -o ! -group "$STORAGE_GID" \) -print -quit)" ]; then
  log "Taking ownership of $DB_DIR"
  chown -R "$STORAGE_UID:$STORAGE_GID" "$DB_DIR"
fi
# The owner's server settings: written by the web (as the storage user), read
# and validated by root. Backups taken before an update: root only.
install -d -m 0700 -o "$STORAGE_UID" -g "$STORAGE_GID" "$CONFIG_DIR"
install -d -m 0700 -o root -g root "$BACKUP_DIR"
install -d -m 0711 -o root -g root "$STAGE_DIR"

# Durable files belong to the storage uid; the untrusted slicer never receives
# direct vault access (it works on private staged copies). A volume restored or
# migrated from elsewhere may arrive with other owners: fix the tree once.
for dir in "$UPLOAD_DIR" "$UPLOAD_DIR/thumbs" "$UPLOAD_DIR/tmp" "$PDF_DIR"; do
  install -d -m 0700 -o "$STORAGE_UID" -g "$STORAGE_GID" "$dir"
done
for dir in "$UPLOAD_DIR" "$PDF_DIR"; do
  if [ -n "$(find "$dir" \( ! -user "$STORAGE_UID" -o ! -group "$STORAGE_GID" \) -print -quit)" ]; then
    log "Taking ownership of $dir"
    chown -R "$STORAGE_UID:$STORAGE_GID" "$dir"
  fi
done
find "$UPLOAD_DIR" "$UPLOAD_DIR/thumbs" "$PDF_DIR" -maxdepth 1 -type f ! -perm 0600 -exec chmod 0600 {} +


# ── Secrets (generated once, kept in the volume) ──────────────────────────────
gen_secret() {
  [ -s "$SECRETS_DIR/$1" ] && return 0
  openssl rand -hex 32 > "$SECRETS_DIR/$1.tmp"
  mv "$SECRETS_DIR/$1.tmp" "$SECRETS_DIR/$1"
  log "Generated $1"
}
[ -n "$(cenv SESSION_SECRET)" ] || gen_secret session-secret

# Admin password: ADMIN_PASSWORD_HASH or ADMIN_PASSWORD in the environment wins
# (hashed here, every boot, into the run directory). Otherwise the owner
# creates one in the browser on first visit, with the setup code migrate
# prints; the web keeps it in the database.
rm -f "$RUN_DIR/admin-password-hash"
if [ -z "$(cenv ADMIN_PASSWORD_HASH)" ] && [ -n "$(cenv ADMIN_PASSWORD)" ]; then
  hash=$(cenv ADMIN_PASSWORD | bun /app/apps/server/scripts/hash-password.mjs | tail -n1)
  [[ "$hash" =~ ^\$2[aby]\$1[2-9]\$ ]] || die "Hashing ADMIN_PASSWORD failed (it must be 10–72 characters)."
  printf '%s' "$hash" > "$RUN_DIR/admin-password-hash"
  chmod 0600 "$RUN_DIR/admin-password-hash"
  log "Admin password set from ADMIN_PASSWORD"
  unset hash
fi
rm -f "$SECRETS_DIR/initial-admin-password"
find "$SECRETS_DIR" -maxdepth 1 -type f -exec chmod 0600 {} +

# ── nginx ─────────────────────────────────────────────────────────────────────
# The owner's server settings first: they choose the proxy and the printer.
load_settings || true
render_nginx || die "The reverse-proxy settings can't be applied. Fix them in admin → Settings → Server
  (or TRUSTED_PROXY_CIDR / REAL_IP_HEADER in the environment), or delete $SETTINGS_FILE."

# ── Printer profiles ──────────────────────────────────────────────────────────
# A printer picked from OrcaSlicer's list (the owner's settings, or
# PRINTER_MACHINE): slice with its own machine and process presets,
# generated from this image's Orca (and regenerated when Orca or the choice
# changes). Unset: no printer yet — a generic stand-in, and no quotes until the
# owner's own printer preset is live.
"$LIB_DIR/printer-profiles.sh"

# ── Profiles folder ───────────────────────────────────────────────────────────
# OrcaSlicer exports the owner keeps in printer/ process/ filament/ (mounted
# read-only at /profiles). The worker syncs them into the live presets; any
# preset there opens every slot to them, as advanced mode does, so web and
# worker both run in advanced mode. The installer's base printer is unchanged.
rm -f "$RUN_DIR/profiles-folder"
if [ -n "$(find "$PROFILES_DIR"/printer "$PROFILES_DIR"/process "$PROFILES_DIR"/filament -maxdepth 2 -type f \
      \( -iname '*.json' -o -iname '*.orca_printer' -o -iname '*.orca_filament' \) -print -quit 2>/dev/null)" ]; then
  : > "$RUN_DIR/profiles-folder"
  log "Profiles folder has presets: advanced profiles on"
fi

log "Ready"
