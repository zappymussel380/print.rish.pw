# Maintenance

Everything durable lives in the container's `/data` volume (`./data` with the
compose file):

| Path | What |
| --- | --- |
| `db/print.sqlite` (+ `-wal`, `-shm`) | The SQLite database: quotations and customer details, settings, the job queue, rate limits, the slice cache. |
| `uploads/`, `pdfs/` | Customer models, thumbnails and quotation PDFs. |
| `config/settings.json` | Server settings from admin → Settings → Server. |
| `printer/` | The printer's generated machine and process presets (rebuilt when needed). |
| `secrets/` | The generated session secret; the setup code until it's used. Root-only. |
| `backups/` | Database snapshots taken before each update and each restore. |

Treat the whole folder as sensitive (it holds customer PII) and keep it on a
local filesystem: SQLite must never sit on a network share.

## Backups

The simplest complete backup: stop the container, copy `data/`, start it.

```bash
docker compose stop && tar -C . -czf print-data-$(date -u +%F).tgz data && docker compose start
```

Live, without stopping the shop, the database alone:

```bash
docker compose exec -T print-farm print-farm backup > print-$(date -u +%FT%H%MZ).sqlite
```

`backup` uses `VACUUM INTO`, a consistent snapshot while the web and worker
keep running. Copy `uploads/` and `pdfs/` alongside it for a full set; a
snapshot taken before the files were copied may name a few files that are
missing, never the other way round, so take the snapshot first.

### From the admin dashboard

Admin → Settings → *Backup & restore* does the same from the browser, as one
bundle or part by part:

| Part | Holds | Downloads as |
| --- | --- | --- |
| Settings | each section can be picked: rates, catalog, material helper, shop profile, FAQ, GST, file clean-up, shipping, email | `.json` |
| Slicer presets | the OrcaSlicer presets uploaded in admin | `.json` |
| Server settings | web address, reverse proxy, printer | `.json` |
| Database | a `VACUUM INTO` snapshot: quotations, customers, the slice cache, and every setting and preset | `.sqlite` |
| Customer files | models, thumbnails, quotation PDFs, showcase photos | `.tar` |

Several parts download as one `.tar` bundle with `manifest.json` first.
Downloads and restores stream (up to 10 GB a restore), so neither the browser
nor the server holds a backup in memory. Passwords and API keys are never in
any part. The database and the customer files hold customers' details: backing
them up or restoring them asks for the admin password again (good for 15
minutes).

Restoring shows what the chosen file holds and lets you pick what to put back.
Settings and server settings apply at once (server settings restart the shop);
files are added, overwriting ones with the same name and deleting none, and
only names the shop itself makes are written. A database is handed to the
container's root `restore` service, which does what `print-farm restore` does
(below) and reports back; the page waits for the restart. A database restore
replaces the settings, presets and admin password with the ones in it, so a
bundle restores either the database or the settings and presets, not both.

## Restore

```bash
docker compose exec -T print-farm print-farm restore < print-….sqlite
```

`restore` (and a database restore from the dashboard) checks the snapshot's
integrity first and changes nothing if it fails. It then pauses the web and worker, keeps the database it replaces in
`data/backups/before-restore-<time>.sqlite`, puts the snapshot in place, runs
the migrations (an older snapshot is brought up to date) and starts every
service again. The ten newest `before-restore-*` snapshots are kept.

Every new image version snapshots the database to
`data/backups/before-update-<time>.sqlite` before it migrates (the five newest
are kept). To roll back: pin the previous image tag
(`ghcr.io/mokshmridul/print-farm:sha-<commit>`), `docker compose up -d`, then
restore that snapshot.

## Upgrading OrcaSlicer or profiles

1. Download the exact official AppImage separately and calculate SHA-256.
2. Update `ORCA_VERSION` and `ORCA_SHA256` in `docker/Dockerfile` (both
   `ARG ORCA_VERSION` lines), `ORCA_SOURCE_COMMIT` to the commit of the release
   tag (`git ls-remote https://github.com/OrcaSlicer/OrcaSlicer.git refs/tags/v<version>`),
   and the worker's `slicerVersion` fallback in `apps/worker/src/config.ts`.
3. Run the calibration-cube smoke gate in [ORCA-PROFILES.md](ORCA-PROFILES.md), then
   `scripts/ci/image-smoke.sh`, which slices under the real sandbox uid — a
   root-run check cannot see permission problems in the extracted AppImage.
4. Scan the extracted runtime and confirm any GUI-only vulnerable assets pruned
   by the Dockerfile remain unnecessary to headless slicing.
5. Bump `SLICE_PIPELINE_VERSION` in
   `packages/shared/src/settings-key.ts`. This is mandatory for any slicer,
   machine, process, or filament change that can affect toolpaths.
6. Rebuild and deploy the image (it builds its printer list from its own
   OrcaSlicer).

Old cache rows remain in the database but the versioned key makes them harmless
misses. Never leave them active after a toolpath-affecting upgrade.
The CI HTTP funnel uses a production-refused synthetic slicer to verify the app
integration only; it does not validate Orca, profiles, or toolpaths and cannot
replace step 3.

## Updating the app

```bash
docker compose pull && docker compose up -d
docker compose ps
docker compose logs --tail 80
```

The container's one-shot `migrate` step snapshots the database, then applies
reviewed SQL migrations before the web or worker starts. Treat destructive
migrations as a release decision: running an older image does not reverse data
changes (restore the snapshot instead).

Pinned image digests, pnpm dependencies, Actions and Trivy are tracked by
CI/Dependabot. Builds use pinned pnpm 11. Review updates and rerun
tests/build/smoke slicing before deployment.

## Monitoring

- `/api/health` reports the database and the worker heartbeat. A worker
  heartbeat missing for more than one minute sends a static, PII-free Telegram
  operator alert when Telegram is configured (at most one per 15 minutes).
- The worker refreshes `worker:heartbeat` in the database; the container's
  health check (`print-farm health`) requires it alongside the web and nginx.
  The web observes it too, so the worker and the untrusted Orca child never
  receive Telegram credentials.
- When Telegram is configured, unexpected checkout exceptions, checkout
  capacity 503s, quotation-PDF failures, the Shiprocket daily cap and ingest
  queue saturation also send static alerts without customer data.
- Watch disk and free inodes, upload/PDF growth, the database size, worker
  restarts/timeouts, migration failures and backup age.

```bash
docker compose logs -f --tail 200
```

## Rotating access credentials

Admin password:

```bash
docker compose exec print-farm print-farm admin-password
```

It prompts and stores the new hash in the database; the next login uses it.
(If `ADMIN_PASSWORD` or `ADMIN_PASSWORD_HASH` is set in `.env`, change it there
instead and `docker compose up -d`.) Changing the hash does **not** revoke already-issued 12-hour admin JWTs. For emergency global
revocation also rotate `SESSION_SECRET`; this invalidates admin sessions,
anonymous quote sessions, and shipping estimate tokens. It does not revoke
30-day quotation capabilities; delete the quotation to revoke one immediately.

Rotating `data/secrets/session-secret` (delete it and restart; `init`
generates a new one) has the effects described above.

## Common issues

| Symptom | Cause / fix |
| --- | --- |
| Upload returns 413 below 300 MiB | An edge proxy does not have an exact `/api/uploads` 301 MiB exception. |
| Upload returns 408 | The absolute 10-minute body deadline elapsed. |
| Upload is queued at 0 but not processing | Check `print-farm health` and the worker's logs; the UI reports when the processor is offline. |
| Upload returns `INGEST_QUEUE_FULL` | The bounded FIFO already has 25 outstanding uploads. Check worker health/latency and disk before raising capacity elsewhere; the bound is intentional. |
| Admin login always fails after a compose edit | A pinned `ADMIN_PASSWORD_HASH` in `.env` is not in single quotes, so Compose interpolated its `$`. |
| Container stops right after starting | `init` or `migrate` failed; the reason is at the end of `docker compose logs`. |
| Slice stays queued | Check worker health and that the pipeline/Orca versions match. |
| `database is locked` in logs | Something outside the container opened `data/db/print.sqlite`; never open it while the shop runs (use `print-farm backup`). |
