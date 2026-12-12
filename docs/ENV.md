# Environment variables

None of these is needed: the shop is set up in the browser, and the server
settings (web address, reverse proxy, printer) are kept in
`/data/config/settings.json`. A variable set here (in a `.env` beside the
compose file, `chmod 0600`) overrides the browser setting of the same meaning,
which is then shown locked.

## Core

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `APP_ORIGIN` | no | the web address in Settings → Server, else `http://localhost:7654` | Exact public origin used for CSRF, cookies, CSP/HSTS, and generated links. HTTPS unless it is localhost or a private-network address; no path/query. With an https origin, a direct LAN visit served through `DIRECT_ACCESS=1` gets non-Secure cookies and no HSTS/upgrade-insecure-requests; every other request is treated as HTTPS. |
| `PRINT_IMAGE` | compose | `ghcr.io/mokshmridul/print-farm:latest` | Image to run. Every commit on main is published as `:sha-<7 hex>` too. |
| `PRINT_PORT` | compose | `7654` | What the container's :7654 is published on, e.g. `127.0.0.1:7654` for loopback only (do that on a server reachable from the internet). |
| `TRUSTED_PROXY_CIDR` | no | Settings → Server | The one transport source allowed to assert the client IP/scheme: one IPv4 host (no prefix or `/32`) or unbracketed IPv6 host (no prefix or `/128`), or `host` for a proxy on the same computer (the container's gateway); startup rejects subnets, lists, hostnames, and invalid/config syntax. Empty: nothing is trusted and every peer is served as itself. |
| `REAL_IP_HEADER` | no | `X-Real-IP` | Where that forwarder puts the client address: `X-Real-IP` or `CF-Connecting-IP`. |
| `DIRECT_ACCESS` | no | `0` | `1`: with `TRUSTED_PROXY_CIDR` set, other peers are served too, each identified by its own address and scheme, instead of getting 403. For LAN access at `http://<PROXY_BIND>:<PROXY_PORT>` beside a tunnel; those visits get non-Secure cookies under their own names. |
| `PRINT_DATA_DIR` | compose | `./data` | Host folder mounted at `/data`: everything durable. |
| `PRINT_PROFILES_DIR` | compose | `./profiles` | Host folder mounted read-only at `/profiles`: the owner's OrcaSlicer exports in `printer/`, `process/`, `filament/` (SELF-HOSTING.md, "The profiles folder"), synced into the live presets when the container starts. Any preset there turns advanced profiles on. |
| `PRINT_MEMORY` / `PRINT_TMP_SIZE` | compose | `12g` / `3g` | Memory ceiling for the whole container, and the in-memory `/tmp` the slicer stages models in. |

Despite its historical name, `TRUSTED_PROXY_CIDR` is deliberately a single-host
allowlist, not a network. It must match the outer proxy's transport address as
the container sees it — the `peer=` field of its nginx access log. Firewall the
published port to the same source; the container's nginx also returns 403 to
every other transport peer. It overwrites `X-Real-IP` and `X-Forwarded-For` and
passes the original transport peer internally as `X-Proxy-Peer-IP`.

### Generated inside the container

`DATABASE_PATH` is not configured: the database is `/data/db/print.sqlite`,
owned by the web's unprivileged user. `SESSION_SECRET` is generated on first
boot (64 hex characters) and kept root-only in `/data/secrets` unless the
environment pins one.

## Session/admin secrets

| Variable | Required | Notes |
| --- | --- | --- |
| `SESSION_SECRET` | no | Generated in `/data/secrets/session-secret` when unset. Pin it (at least 32 random bytes) only to keep an existing install's value. Signs purpose-separated quote, admin, and shipping tokens. |
| `ADMIN_PASSWORD` | no | Overrides the owner's password; hashed at every start, never stored. |
| `ADMIN_PASSWORD_HASH` | no | A pinned bcrypt hash (cost 12+); overrides the owner's password. Without either, the first visitor creates one with the one-time setup code from the container log; it is kept in the database and changed with `print-farm admin-password`. |

Docker Compose interpolates `$` in `.env`: put a pinned bcrypt hash in single
quotes (`ADMIN_PASSWORD_HASH='$2a$12$…'`), or double every `$` to `$$`.

## Printer

| Variable | Default | Notes |
| --- | --- | --- |
| `PRINTER_MACHINE` | Settings → Server | No default printer. Unset (here and in the browser): advanced mode on a generic placeholder, and no quotes until your own OrcaSlicer printer preset is live. Otherwise an exact OrcaSlicer machine preset (`/etc/print-farm/printers.tsv` in the image); `init` generates its profiles into `/data/printer` and regenerates them when the choice or OrcaSlicer changes. |
| `PRINTER_MULTI_MATERIAL` | `0` | `1` for an AMS/MMU/tool changer (automatic multicolour). |
| `ADVANCED_PROFILES` | `0` | `1`: the owner uploads OrcaSlicer presets in admin → Slicer profiles. |
| `PRINTER_DISPLAY_NAME` | | The printer's name in customer copy. |

## Business and third-party services

| Variable | Default | Notes |
| --- | --- | --- |
| `WHATSAPP_NUMBER` | empty | International digits only. Fallback for the WhatsApp number in admin → Site; empty in both disables the pre-filled handoff. Customer/order details are sent to WhatsApp when used. |
| `CONTACT_EMAIL` | empty | Unused. The public contact email, phone and address are set in admin → Site. |
| `GOOGLE_MAPS_EMBED_URL` | empty | Optional exact Google Maps HTTPS embed URL; enables Google in CSP `frame-src`. |
| `RESEND_API_KEY` / `MAIL_TO` | none | Contact-form delivery through Resend, used until admin → Settings → Email is saved (which also offers SMTP and replaces all three). Without either, the contact page shows WhatsApp and the shop's details instead of a form. Messages contain the submitted name, email, subject, and message. |
| `CONTACT_FROM` | unset (mail off) | Verified Resend sender (until admin → Settings → Email is saved). |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | empty | Both enable order notifications containing customer/order details and static, PII-free operator alerts. These remain web-only secrets. |
| `TELEGRAM_MESSAGE_THREAD_ID` | empty | Optional positive Telegram forum topic ID. |
| `SHIPROCKET_EMAIL` / `SHIPROCKET_PASSWORD` | none | Optional API-user credentials for shipping estimates; do not use the dashboard login. Used until admin → Shipping is saved, which then replaces all three. Without either, the quote page has no shipping estimator. |
| `SHIPROCKET_PICKUP_PINCODE` | unset (shipping off) | Workshop origin pincode (until admin → Shipping is saved). |

Treat third-party configuration as a privacy decision, not only a technical
one. Review vendor retention/access terms before enabling it.

## Files, quotas, and retention

| Variable | Default | Notes |
| --- | --- | --- |
| `UPLOAD_DIR` | `./data/uploads` | Model/thumbnail vault (fixed at `/data/uploads` in the image). |
| `PDF_DIR` | `./data/pdfs` | Quotation PDF vault (fixed at `/data/pdfs` in the image). |
| `MAX_UPLOAD_MB` | `300` | Per-file limit; values above the hard 300 MiB cap are reduced to 300. |
| `MAX_SESSION_UPLOAD_MB` | `900` | Persistent active-upload bytes per anonymous quote session. |
| `UPLOAD_WINDOW_MB` | `900` | Accepted upload bytes per observed IP per 10 minutes. |
| `DOWNLOAD_WINDOW_MB` | `1200` | Model download bytes per observed IP per 10 minutes. |
| `STORAGE_RESERVE_MB` | `2048` | Free-space reserve preserved by capacity reservations and final checks. |
| `MAX_MODELS_PER_SESSION` | `20` | Active models in one quote session. |
| `UPLOAD_RETENTION_HOURS` | `48` | Unattached upload lifetime. This and the two below apply until admin → Settings → File clean-up is saved. |
| `FILE_RETENTION_DAYS` | `30` | Model-file lifetime after all referencing quotations are terminal and old. Quotation/model rows and PDFs remain until the quotation sweep. |
| `QUOTATION_RETENTION_DAYS` | `90` | Deletion threshold measured from `updatedAt` for `COMPLETED`, `DELIVERED`, and `CANCELLED` quotations. Policy caps the threshold at 90 days, so larger values are reduced to 90; the next daily sweep deletes the quotation and its customer/contact/address data, items/history, PDF, and models that become unreferenced. Non-terminal quotations do not age out. |

## Worker

| Variable | Default | Notes |
| --- | --- | --- |
| `WORKER_CONCURRENCY` | `1` | Parallel slicers; hard maximum 8. Concurrent slicers share one container CPU/memory quota, so extra concurrency degrades heavy slices into timeouts rather than adding throughput. |
| `SLICE_TIMEOUT_SECONDS` | `600` | Per-slice timeout; hard maximum 900 seconds. Sized for sculpt-detail models on the worker's shared CPU quota. |
| `THUMB_SIZE` | `512` | Square PNG size; hard maximum 1024 px. |
| `ORCA_BIN` | `/opt/orca/AppRun` | Baked-in executable. |
| `ORCA_VERSION` | `2.5.1` | Must agree with the pinned image/cache pipeline version. |
| `STEP_CONVERT_BIN` | `/usr/bin/occt-draw` | OpenCASCADE DRAW harness used to tessellate STEP uploads inside the parse sandbox (baked into the worker image). |
| `STEP_CONVERT_TIMEOUT_SECONDS` | `120` | Per-file STEP→STL conversion timeout; hard maximum 600 seconds. |
| `PROFILES_DIR` | `/data/printer` | The printer's generated profile set. |
| `SLICE_WORK_DIR` | `/tmp/slice-jobs` | Private per-job scratch root. |
| `SLICER_UID` / `SLICER_GID` | `1002` / `3000` | Base identity for untrusted per-job slicer processes. |
| `STORAGE_UID` / `STORAGE_GID` | `1001` / `1001` | Durable storage owner. |
| `LOG_LEVEL` | `info` | Structured web/worker log level. |
| `ALLOW_INSECURE_SLICER` | false | Dangerous local-development escape hatch. Ignored in production; never deploy it. |
| `STUB_SLICER` | false | Source-run HTTP-flow harness only. Literal `true` requires `NODE_ENV=development` or `test`; worker startup refuses it otherwise. It writes synthetic cache rows, so use only a disposable integration database. Intentionally absent from Compose. |

The worker also receives `MAX_UPLOAD_MB`, `MAX_SESSION_UPLOAD_MB`,
`MAX_MODELS_PER_SESSION`, and `STORAGE_RESERVE_MB`, because the ingest consumer
rechecks those limits authoritatively before it creates `UploadedModel` rows.
Ingest concurrency (globally one), queue admission (25), ticket retention
(about one hour), and temp ownership (at most two hours) are safety constants,
not deployment tuning knobs.

## Process exposure

Each process inside the container gets an environment built from scratch by
its run script (`docker/rootfs/usr/local/lib/print-farm/*-run.sh`); values are
exported, never placed on a command line. The container's own environment
snapshot (`/run/s6/container_environment`) is readable by root only.

- `migrate`: only the database path; exits after the snapshot and migrations.
- `web`: explicit allowlist of the database path, session/admin and
  configured provider secrets, and web quota settings.
- `worker`: the database path, storage paths, and worker
  knobs only. It receives no session/admin/provider secrets. Heartbeat alerting
  is observed and sent by web. Each Orca process gets a private model copy and
  a minimal explicit, credential-free environment containing only process
  basics such as `PATH`, locale, `HOME`, and `XDG_RUNTIME_DIR`, under its own
  uid, which can read neither `/data`, `/data/secrets`, the environment
  snapshot nor another process's environment. The container's memory and PID
  limits apply to everything in it — web included — not
  individually to each Orca process; slicer and parse children run under
  `choom -n 1000` so the kernel reaps them first. The slicer timeout is per
  job. `STUB_SLICER` is never forwarded.
