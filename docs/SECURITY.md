# Security review

Last reviewed: **2026-07-13**. The review covered the web/API routes, session and
quotation access controls, geometry parsers, queue/worker boundary, native
OrcaSlicer execution, storage/retention, database schema, dependencies,
containers, Compose, nginx, and deployment documentation.

Security is a moving target. The controls below reduce identified risk; they do
not make uploaded models or the service intrinsically safe.

## Threat model

Model uploads, filenames, multipart framing, JSON bodies, quote fields, slice
settings, request timing, and bearer capabilities are attacker-controlled.
Valid STL, 3MF, OBJ, and AMF files can target CPU, RAM, disk, archive/XML
parsers, native OrcaSlicer, and an administrator's desktop tools. Anonymous
clients may distribute traffic across IP addresses. A compromised native
slicer is assumed able to control all of its output.

The public reverse proxy, host/LXC, trusted Node orchestrator, the SQLite database file,
and secret store are trusted. OrcaSlicer is not a security boundary.

## Implemented controls

| Area | Controls |
| --- | --- |
| Requests and CSRF | Mutations require same-origin Fetch Metadata or an exact `Origin`. JSON is streamed through route-specific byte ceilings even without `Content-Length`; nginx defaults non-upload bodies to 64 KiB. Rate-limit updates are single `BEGIN IMMEDIATE` transactions and rejected floods do not grow the scored-member table. |
| Sessions and admin | HS256 JWT verification pins issuer, audience, algorithm, and purpose. Production cookies are `Secure`, `HttpOnly`, `SameSite=Strict`, and `__Host-` prefixed. Authenticated admin APIs repeat authorization in the handler; login bcrypt work is admitted through a short database-held lease, limited per IP, and capped by an IP-independent failed-password budget. Security-critical production environment values fail closed at startup. |
| Quotation access | New 256-bit capabilities are stored only as SHA-256 verifiers and expire after 30 days. The browser transports the initial token in a URL fragment, redeems it through a same-origin rate-limited POST, clears the fragment, and uses a per-quotation `HttpOnly` cookie. Confirmation/PDF responses are private, `no-store`, `no-referrer`, and `noindex`. Query parameters never grant quotation access. |
| Upload storage | One file is streamed to an exclusively created private `0600` temporary file, then ownership of that UUID name and its worst-case expansion reservation transfers to a bounded ingest ticket. The worker re-derives the path, opens it without following symlinks, and verifies regular-file size and SHA-256. Original STL/OBJ/raw-AMF bytes are copied from that descriptor to an exclusively created unpredictable UUID path; every 3MF and zipped AMF is instead persisted as canonical binary STL using the same exclusive creation. Controls include hard file/session/model limits, per-IP byte budgets, an atomic 25-ticket admission bound, capacity reservations retained through terminal processing, and a final free-space recheck preserving a 2 GiB reserve by default. |
| Geometry parsing | Text models are limited to 32 MiB, 2.5 million vertices, and four million triangles. XML that becomes a DOM is limited to 32 MiB, 400,000 elements, and depth 128; a 3MF model part is streamed instead, up to 512 MiB, leaving at most 100,000 structural elements. Archives are limited to 1,024 ZIP entries, 768 MiB total relevant extraction, 20 plates, and bounded 3MF component expansion. Each parse child runs under a uid no other running child has. DTDs, duplicate relevant 3MF entries, oversized tags/settings, invalid consumed indices, unknown units, and decompression overruns are rejected. App-selected archive geometry is normalized to millimetres and binary STL, so the original attacker-controlled ZIP namespace never reaches Orca; downstream STL parsing is still a separate parser boundary. Parsing runs in the backend-only worker under BullMQ local and global concurrency one, not on the public web event loop. |
| Ingest and slice queues | Ingest tickets are fresh UUIDs, session-owned, rate-limited when polled, retained about one hour, and expose only a count ahead plus validated model results/customer-safe errors. Worker-controlled queue data never supplies a filesystem path. Persistent slice identities include pipeline/profile version, stored model format, canonical file hash, and canonical slice settings, preventing cross-format/polyglot or stale-profile reuse. Each slice retry receives a fresh attempt UUID/job ID; all claims and writes conditionally match the live generation. The worker reloads authoritative rows and verifies job UUIDs, model/hash/settings/result binding before use. |
| Native slicer | Every production job receives a size/hash-verified private copy and distinct UID/GID. Orca runs with a minimal explicit credential-free environment, no capabilities, `no-new-privileges`, no internet route, a per-job timeout, and escaped-process reaping by UID. Telegram alerting stays in the web service, which observes the worker's database heartbeat; neither provider credentials nor an edge network are added to the worker. CPU, RAM, and PID limits are aggregate worker-container limits shared by concurrent slicers, not per-Orca resource quotas. Trusted reads reject symlinks and bound result JSON, output archive, metadata, strings, and numeric statistics. A reaping failure terminates the worker before a UID can be reused. The source-run CI funnel may substitute fixed synthetic measurements only after the same no-follow size/hash staging; the process-level flag is not queue-controlled, is refused outside explicit development/test mode, is absent from Compose, and must use disposable stores. |
| Operator alerts | Unexpected checkout exceptions, checkout capacity 503s, quotation-PDF failures, the Shiprocket daily cap, ingest queue saturation, and a worker heartbeat missing for more than one minute send static, PII-free Telegram alerts. Per-kind database claims cap sends to one per 15 minutes and carry a suppressed count into the next message; an in-process fallback retains the cap if the claim cannot be written. Alerts are fire-and-forget and never change customer-path results. |
| Checkout, retention, and cleanup | Checkout atomically marks each model single-use; per-IP limits plus a 200/day global circuit breaker bound permanent rows/PDFs/notifications. PDFs are capped at 20 MiB and use a short database lease around the final free-space check and exclusive write. Terminal quotation states are immutable through conditional state transitions, allowing cleanup to establish a stable lifetime boundary. Paginated cleanup handles unattached uploads, purges terminal quotations' model files after 30 days, and deletes terminal quotation rows with their customer fields, PDFs, and now-orphaned models on the daily sweep after a configured threshold capped at 90 days. Non-terminal quotations are never aged out. Orphaned derived files are reconciled using server-derived paths. |
| Database | One SQLite file on a host-local Docker volume (`/data/db`, mode 0700, owned by uid 1001), mounted only into migrate, api and worker. No database server or Redis listens anywhere; the worker container has no network at all. Every Orca job runs under its own uid with no access to `/data/db`. There are no database roles: api and worker both hold full read/write access to the file, and the rules the former PostgreSQL grants enforced are application rules (see below). Production query logging is disabled. |
| Browser and proxy | No inline script runs anywhere (`script-src 'self'`, every script from content-hashed `/assets/`); CSP also denies objects, framing, foreign forms, and foreign connections. Only styles retain `unsafe-inline`. HSTS is emitted for HTTPS deployments. Startup requires one exact trusted proxy host and rejects subnets/config syntax; untrusted peers receive 403. Forwarding headers are overwritten, IP keys are parsed/canonicalized, access logs omit args/referrers, and routine nginx error logs are suppressed because they can include full targets. |
| Containers and supply chain | Runtime filesystems are read-only apart from explicit volumes/tmpfs; ports, PIDs, memory, CPU, capabilities, and networks are constrained. The public `runner` target holds only the server; the migration CLI lives in the one-shot `migrate` target. Final images remove package-manager tooling, and the worker prunes a vulnerable GUI-only Swiper bundle unused by headless slicing. Images/Orca are pinned; pnpm 11 has a 24-hour release delay; CI runs locked verification, a real HTTP upload/queue/checkout/PDF funnel against disposable services, CodeQL, and Trivy source scanning. |

On 2026-07-13, a full `pnpm audit` reported **0 known vulnerabilities** across
production and development dependencies. That is a dated observation, not a
guarantee; CI and update automation are the ongoing controls.

## Residual risks

- Geometry inspection is bounded, globally serialized, and off the public web
  event loop, closing the former advisory-lock overlap and web-availability
  risk. It remains synchronous inside the trusted worker orchestrator, so a
  parser crash/OOM can disrupt that container. A short-lived credential-free
  child process or dedicated ingest VM remains the stronger isolation boundary.
- The bcrypt and PDF-write critical sections use the same non-renewing
  database-held lock primitive with shorter leases. Rate limits, exclusive PDF creation, and
  final capacity checks remain independent controls, but a lease is not proof
  that an old holder stopped executing.
- Orca shares the worker container and host kernel. UID/capability/network and
  output controls reduce impact but are weaker than a disposable VM. A
  compromised slicer can also return plausible, in-range but false time/weight
  figures and influence pricing; monitor outliers and manually review valuable
  orders.
- Admin authentication is a single static password without MFA. Admin JWTs live
  for up to 12 hours and have no targeted revocation list; rotate
  `SESSION_SECRET` for emergency global revocation. The global failure budget
  bounds distributed guesses but can be exhausted to delay legitimate login.
- A stolen quotation capability remains usable until its 30-day expiry or the
  quotation is deleted. Hashing protects capabilities at rest, not after
  browser, message, or endpoint compromise.
- Per-IP limits can inconvenience large NATs and can be bypassed by distributed
  clients. Capacity reservations preserve free disk and checkout is globally
  capped, but a botnet can consume allowed storage or exhaust the daily cap to
  deny legitimate submissions. Enforce upstream bot/connection/rate controls
  and alert on usage.
- Client-IP provenance still depends on the outer edge overwriting forwarding
  headers and on its transport source not being shared with unauthorized
  callers. The exact-host validator fails closed, but mTLS or another
  authenticated proxy link is stronger than address-based trust.
- Terminal quotation rows, their contact/address fields, and PDFs are deleted
  automatically by the daily sweep after the configured threshold (90 days by
  default and at most), but non-terminal quotations do not age out; the
  operator must complete, deliver, or cancel each order to start that stable
  window.
  Checkout, contact, and shipping workflows intentionally send relevant PII to
  WhatsApp, Telegram, Resend, and Shiprocket when configured. The local sweep
  cannot delete copies held by those providers or retained backups, so enforce
  suitable vendor and backup retention separately.
- **No database least privilege (accepted, December 2026).** Under
  PostgreSQL the web and worker used separate roles: only the worker could
  insert `UploadedModel` or write slicer measurements and raw metadata, the
  web could not change the schema, and the migration owner's credential never
  reached a long-running service. A single SQLite file has no roles, so a
  compromised api process can now read and write every table, including the
  ones it previously could not. What remains is the process boundary (the
  slicer and parser children never get the file), file ownership, and the same
  rules re-expressed as guarded statements with tests (single ingest consumer,
  `modelNotQuoted` delete fences, conditional status transitions). This was
  traded for removing the PostgreSQL and Redis services and their client
  libraries.
- **Pages and API share one process (December 2026).** The Next.js pages
  service is gone: one Bun server (`api`) renders every page and serves the
  API, so the page renderer holds the same secrets and volumes as the API.
  Session cookies (HS256, `crypto.subtle`) and the admin password check
  (`Bun.password`, reading the existing bcrypt hashes) are verified there; the
  admin pages and `/api/admin/*` check the same cookie in the router. Pages
  are built from an auto-escaping template, and data for page scripts is
  embedded as JSON with `<` escaped.
- CSP still permits inline styles (the site accent `<style>` and `style`
  attributes the admin editors set). Script execution is `script-src 'self'`
  with no inline script, but removing `style-src 'unsafe-inline'` would
  further reduce style-injection impact.
- Responses are compressed (zstd/br/gzip) by the server, HTML included, as
  the edge already gzipped HTML before. Compression of a page that reflects
  attacker input next to a secret is the BREACH pattern; no page embeds a
  CSRF token or other secret beside reflected input (state changes rely on
  Origin checks and SameSite cookies), and that should stay true.
- Showcase photos are re-encoded to WebP in the admin's browser and the
  server re-parses JPEG/PNG/WebP structurally, dropping EXIF/XMP/text
  chunks and refusing animated WebP; it never decodes pixels.
- An administrator may download a hostile but valid model. Treat downloads as
  untrusted and inspect/open them only in patched, isolated desktop software.
- Encryption at rest protects powered-off media, not a compromised running
  host. Keep encrypted, immutable/off-host backups with credentials unavailable
  to the application host, and regularly test restores.
- Pinned artifacts and automated scans reduce supply-chain drift, but newly
  disclosed dependency, base-image, kernel, or Orca vulnerabilities remain
  possible between scans and upgrades. The 2026-07-13 all-advisory image scan
  still reported 19 HIGH/CRITICAL Debian records in the public runner and 35 in
  the migration image that Trivy marked unfixed, deferred, or will-not-fix; the
  worker reported none. CI's fix-available gate does not make those residual
  base-image findings disappear, so track them and refresh the pinned base.
- Explicitly approved dependency lifecycle scripts still execute trusted build
  code. Docker excludes `.env` files from build context; likewise, do not run
  package installation with production secrets exposed to the process or
  checked-out worktree.

## Operational rules

- Never expose port 8080 to the public internet, and never put the `db` volume
  on a network filesystem or share it with another container. Firewall
  8080 to the actual reverse-proxy source, set `TRUSTED_PROXY_CIDR` to that one
  host, and require the outer edge to overwrite both IP forwarding headers.
- Require HTTPS at the public edge, redirect HTTP, emit HSTS there, and omit
  query strings/referrers from every upstream access log.
- Keep `.env` mode `0600`; use independent random secrets/passwords and rotate
  all affected credentials after suspected disclosure.
- Run dependency installation/builds in a clean environment without production
  credentials. Review changes to `allowBuilds`, the lockfile, and any
  minimum-release-age exception as code-execution changes.
- Do not log model contents, bearer capabilities, credentials, or customer
  name/email/phone/notes. Restrict and expire logs and backups as PII.
- Bump `SLICE_PIPELINE_VERSION` whenever Orca or any machine/process/filament
  profile can affect toolpaths. Update the pinned Orca checksum and pass a
  known-model smoke test before deployment.
- Review migration SQL before release, verify the `migrate` service succeeds,
  and never give its owner URL to the web or worker service.
- Test restore procedures; a backup that has not been restored is unverified.
