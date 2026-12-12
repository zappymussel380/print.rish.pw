# Architecture

## Overview

One container (`docker/Dockerfile`) runs every process under the s6-overlay
supervisor, behind its own nginx on port 7654. They share a pnpm workspace:

- **web** (`apps/server`) — a Bun HTTP server (`Bun.serve`) for every `/api`
  route and every page. Route handlers live in
  `app/api/**/route.ts` and take a web-standard `Request`; `server/router.ts`
  matches them, gates `/api/admin`, and adds the security headers. It is the
  only process holding provider credentials (mail, Telegram, Shiprocket) and
  the only one that writes uploads and PDFs.
  - **Pages** (`pages/`): the public pages (home, pricing, materials, FAQ,
    contact, find models, recent prints), the quote builder (`/quote`,
    `/quote/details`), the quotation confirmation, and the admin sign-in,
    dashboard and editors (`/admin/*`, gated by the session cookie) are plain
    functions returning HTML from the auto-escaping ``html`…` `` template
    (`pages/html.ts`); `pages/layout.ts` is the shared shell. Data a page's
    script needs travels in a `<script type="application/json">` block. Styles
    are one hand-written stylesheet (`public/site.css`); behaviour is ES
    modules in `client/` — small ones for the public pages, a store-driven
    quote builder (`client/quote/`, with the three.js viewer as a lazy chunk),
    and the admin editors (`client/admin/`, each a state object re-rendered by
    a small `renderer()` that keeps focus and caret). Links between pages are
    ordinary page loads, animated by cross-document view transitions.
  - **Assets** (`/assets/`): `client/*.ts` is bundled by `Bun.build` in
    memory when the server starts (no build step, content-hashed URLs cached
    as immutable); `public/` is served with a `?v=` hash, the stylesheet
    minified by `Bun.build` in production. Every text asset is compressed
    once at startup as zstd, br and gzip; pages and JSON responses of 1 KB
    or more are compressed per request (`lib/compress.ts`), zstd first. No inline
    script runs on these pages, so their CSP is plain `script-src 'self'`.
- **worker** (`apps/worker`) — queue consumers that inspect uploads, run
  OrcaSlicer, render thumbnails, and perform the daily retention sweep. It has
  no network. Bun builds it into self-contained bundles that run on Node 24,
  whose V8 heap ceiling bounds the untrusted parse child.
- **migrate** (s6 one-shot) — snapshots the database when the image version
  changed, applies the numbered SQLite migrations and prints the first-run
  setup code; the web and worker start only after it succeeds.
- **nginx** — the only listener outside the container (:7654); per-route body
  limits and the trusted reverse proxy (admin → Settings → Server).
- **settings** — watches `data/config/settings.json` and applies a change
  (printer profiles, nginx, restarts of web and worker).

They share three workspace packages:

- **`@print/db`** — the SQLite schema and migrations, the `sql` query helpers,
  the job queue (`jobs.ts`) and expiring keys (`kv.ts`).
- **`@print/shared`** — the pricing engine, the product catalog, zod schemas,
  the settings key, the WhatsApp/order-summary builders, money/format helpers.
- **`@print/geometry`** — a dependency-light parser for STL/3MF/OBJ/AMF that
  returns a triangle soup, bounding box and volume (no three.js in Node).

There are no backing services. All state is one SQLite file (WAL) in
`/data/db`, shared by web and worker: business tables, the ingest/slice/
profile/maintenance job queue, slice-cache coordination, rate limits, locks, and
the worker heartbeat. See [DATABASE.md](DATABASE.md).

```
   your reverse proxy (TLS) ──▶ :7654 ┌──────────── print-farm container ────────────┐
                                      │  nginx ──▶ web (Bun, 127.0.0.1:3001)          │
                                      │              │                                │
                                      │   /data/db/print.sqlite ◀── worker (Node)     │
                                      │   (tables, jobs, kv)          │ OrcaSlicer    │
                                      │   /data/uploads, /data/pdfs   │ under private │
                                      │                               │ uids          │
                                      └───────────────────────────────────────────────┘
```

Only nginx listens outside the container. TLS terminates at the reverse proxy
in front of it — see [DEPLOYMENT.md](DEPLOYMENT.md).

## Request flows

### Upload
`POST /api/uploads` streams the multipart body through busboy to an exclusively
created private temporary file, hashing (sha256) as it flows. It has a
10-minute absolute deadline in addition to proxy idle timeouts. After transport
checks, the API process enqueues a UUID ticket and returns `202` with the real
count of jobs ahead. The session-owned status endpoint reports queued,
processing, done, or a customer-safe failure without disclosing another
customer's filename or job data.

The backend-only worker consumes ingest tickets in FIFO order. The queue's global
concurrency (enforced inside the claim transaction) and local worker concurrency are both one, preserving strict
one-at-a-time geometry inspection even if a worker replica is accidentally
added. It re-derives the UUID temp path under `UPLOAD_DIR`, opens it without
following symlinks, and verifies its queued size and SHA-256 before parsing.
Original STL/OBJ/raw-AMF bytes are copied from the verified descriptor to an
exclusively created server-derived UUID path. Every 3MF and zipped AMF is
instead converted from the app-selected triangle stream to bounded binary STL
before persistence, so the original
attacker-controlled ZIP namespace never reaches the native slicer. Downstream
STL parsing remains a separate parser boundary. Supported model units are
normalized to millimetres.

Because the slicer receives one merged mesh, it cannot separate a 3MF's parts —
so a 3MF holding several build items is split and re-arranged here instead.
Each item is resolved on its own and shelf-packed onto bed-sized plates: parts
that share a plate ship as one prearranged-plate STL, and parts that overflow
open another plate and become their own priced model. `printable="0"` is read
but not obeyed; honouring it silently dropped geometry from the mesh, the slice
and the price alike. A 3MF with a single build item keeps its authored
coordinates and its original toolpath. Rows are scoped to an anonymous signed `qsid`
session cookie.
The route enforces a 300 MiB hard file limit, byte and session quotas, a storage
reserve, archive/XML expansion limits, at most 20 3MF plates, and a global
four-million-triangle/one-million-vertex budget. XML element/depth and OBJ line
budgets prevent small-input structural explosions. Relevant 3MF entries share
one aggregate decompression budget; storage reservations and session quotas use
the final expanded STL byte count. The sole global consumer rechecks session
model/byte limits immediately before persistence, so no per-session advisory
lock is needed. Atomic admission caps outstanding uploads at 25; each accepted
job retains its worst-case expansion reservation until terminal cleanup.
Cross-replica byte reservations and a final filesystem check preserve the
configured free-space reserve independently. A worker crash leaves bounded
state for the reservation TTL and the two-hour temp-file sweeper.

### Slice + live pricing
The quote page requests a slice per model+settings via `POST /api/slices`:

1. Cache key = `sha256(file)` (`fileHash`) + `settingsKey`, where the latter is
   `pipeline-version:format:material:layerHeightUm:infillPct:supports`.
   Version and format prevent stale-profile and cross-format/polyglot reuse;
   colour/quantity remain excluded.
2. A completed hit is returned immediately; a queued/running hit checks that a
   live queue job still exists. An explicit re-request conditionally changes a
   failed result back to queued with a fresh attempt UUID/job ID. A miss creates
   a `SliceResult` row and enqueues a queue job whose ID is deterministic for
   that attempt (natural dedup of identical in-flight requests). Worker writes
   conditionally match the live attempt, so stale jobs/failure events cannot
   overwrite a newer or terminal state. The client polls `GET /api/slices/:id`
   every 1.5 s.
3. The trusted worker reloads the database-owned path and validates settings,
   type, size, and SHA-256 while staging a no-follow private copy. It writes a
   per-job process profile, then launches OrcaSlicer under `setpriv` with a
   unique uid/gid, no capabilities, and a minimal explicit credential-free
   environment. Concurrent jobs cannot read each other's scratch directories
   or the upload vault. CPU, memory, and PID ceilings apply to the aggregate
   worker container, while the slicer timeout applies per job.
   CI's source-run HTTP funnel replaces only the native Orca invocation with
   fixed synthetic measurements after this staging check. That process-level
   mode is refused outside explicit development/test environments and is never
   forwarded by production Compose.
4. Orca's `--pipe` JSON reports real `total_percent` progress. The worker stores
   that percentage and stage in the database, while the client polls every 1.5 s.
5. The worker parses `Metadata/slice_info.config` from the exported 3MF for
   bounded/plausible weight/time fields, renders a work-bounded thumbnail, and
   marks the result complete. Progress writes are monotonic, coalesced, and
   limited to one per second so slicer-controlled messages cannot build a DB
   backlog.

Pricing is a **pure, isomorphic** function (`@print/shared/pricing`). The client
reprices instantly from cached slice results; the server reprices
authoritatively at checkout — client totals are never trusted.

### Checkout
`POST /api/quotations` rebuilds every line from DB slice results and reprices.
In one transaction it atomically claims each model as single-use, allocates an
`RSP-<year>-<seq>` number, and persists quotation/items/history. It then renders
a size-bounded PDF under a short database-held lease around the final free-space check
and exclusive write. Per-IP limits and a global daily circuit breaker bound
permanent-row/PDF/notification amplification.

The raw 256-bit customer capability is returned once and transported to the
confirmation page in a URL fragment, which is not sent in HTTP. Client code
redeems it with a same-origin bounded POST, receives a per-quotation HttpOnly
cookie, and removes the fragment. Only a SHA-256 verifier and 30-day expiry are
stored. Confirmation/PDF responses are private/no-store/no-referrer.

## Design decisions

- **No mathematical estimation in production.** Every customer price is backed
  by real toolpaths. This is the whole point, and dictates the async worker +
  cache design. The disposable CI funnel's conspicuously synthetic result is a
  test harness, not a pricing mode.
- **Readable, versioned settings key.**
  `orca-2.4.1-a1-v1:stl:PLA:200:15:auto` is debuggable and collision-free by
  construction.
- **Worker renders its own thumbnails.** The OrcaSlicer CLI (`--slice 0`) does
  not emit a plate thumbnail, so the worker rasterises the parsed mesh itself (a
  small software renderer — no GL, no native deps).
- **Integer paise everywhere.** No floating-point money.
- **Catalog passed as a parameter** to the pricing engine, so a future
  DB-backed catalog needs no engine changes.
- **Native slicer is untrusted.** It receives a private verified model copy,
  cannot read the orchestrator environment through `/proc`, has no capabilities,
  and runs without internet egress. Its output is size/decompression bounded and
  read without following symlinks. This limits impact; it is not a VM boundary.

## Scale triggers

The current shape is sized for a single-operator print service. Two signals
mark the point where it needs revisiting:

- **Ingest capacity.** The upload ingest queue runs one consumer at
  concurrency 1. When the queue-saturation operator alerts (80 %/full) become
  a regular occurrence rather than a burst anomaly, revisit ingest capacity:
  raise consumer concurrency, move parsing into a child process, or split
  ingest into a dedicated service/VM (the deferred process-isolation option).
- **Poll-path load.** Quote-page polling (upload tickets ~1.5 s, slice status
  ~2 s) is served uncached. At roughly 10× today's quote-page concurrency,
  revisit poll-path caching (short-TTL caching of status payloads or
  server-sent events) before scaling the api tier.

See [PRICING.md](PRICING.md), [ORCA-PROFILES.md](ORCA-PROFILES.md) and
[DATABASE.md](DATABASE.md) for the details of each subsystem.
