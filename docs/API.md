# API reference

All handlers use the Node runtime. Mutations require same-origin Fetch Metadata
or an exact `Origin`; session cookies are `SameSite=Strict`. Database-backed rate limits apply
per observed client IP unless noted. JSON routes stream through endpoint-specific
byte ceilings, including chunked requests. Errors use
`{ "error": { "code", "message", … } }`.

## Quote flow

### `POST /api/uploads`

Streams one multipart model to a private temporary file, hashes it, performs
transport/early quota checks, and enqueues a session-owned ingest ticket. The
worker subsequently interprets it with the bounded application parser and
creates model row(s). Geometry selected from every 3MF and zipped AMF is
normalized to bounded binary STL before persistence; downstream code and Orca
receive that STL rather than the attacker-supplied archive. Multi-plate 3MF can
produce several STL-backed models. The original archive metadata and textures
are not retained or returned by the model download endpoint.

- 300 MiB hard file limit and 10-minute absolute body deadline
- 20 requests and 900 MiB accepted bytes per IP/10 minutes by default
- session model/byte quotas apply to final canonical bytes; the shared
  free-space reservation covers worst-case archive expansion
- a FIFO admission cap bounds accepted/in-flight files to 25; the disk
  reservation transfers to the worker and is released on terminal processing
- `202 { ticket, position }`, where `position` is the count of jobs ahead
- `408 UPLOAD_TIMEOUT`, `413`, `422`, `429`, `503 INGEST_QUEUE_FULL`, or
  `507 STORAGE_LOW`

### `GET /api/uploads/status/:ticket`

Polls an ingest ticket owned by the current quote session. Unknown, expired,
malformed, and other-session tickets share the same 404. The endpoint validates
worker results before returning them and never exposes raw queue failure text,
paths, session IDs, or another customer's job data.

- queued: `{ status: "queued", position, processorOnline }`
- processing: `{ status: "processing" }`
- done: `{ status: "done", model, models }`
- failed: `{ status: "failed", error: { code, message } }`

Completed and failed tickets remain pollable for about one hour. The browser
polls around every 1.5 seconds through a ticket-scoped rate-limit bucket.

### `GET /api/models`

Returns `{ count }` for active unattached models owned by the quote session.
Use `?include=models` to return `{ count, models }` with the restorable model
descriptors.

### `DELETE /api/models`

Body `{ keep: [modelId, …] }`; atomically removes this session's unattached
models not present in `keep`. Body limit 16 KiB.

### `GET /api/models/:id/file`

Downloads session-owned/admin model bytes through a no-follow regular-file
descriptor. Includes per-IP download byte limiting. Returns `410 FILE_EXPIRED`
after retention removes the model file.

### `GET /api/models/:id/thumb`

Returns or regenerates a bounded PNG thumbnail for a session-owned/admin model.

### `DELETE /api/models/:id`

Atomically removes an unattached model from the current session.

### `POST /api/slices`

Body `{ modelId, settings }`. The model must belong to the current session.
Cache identity includes pipeline/profile version, stored model format, file
hash, and canonical settings. A miss creates a `SliceResult` and enqueues one
validated job. A `DONE` hit returns immediately; a queued/running hit repairs a
missing non-live queue job when authoritative state still permits it. An
explicit request for a `FAILED` result conditionally changes it back to
`QUEUED` with a fresh attempt/job generation and returns 202; worker writes are
bound to that generation, so an older job cannot overwrite it. A concurrent
loser returns the current state. Limit: 60/IP/10 minutes.

- `200` existing/current state or `202` newly created/retried queue attempt
- `{ sliceId, status, result, error }`

### `GET /api/slices/:id`

Polls a slice owned indirectly by this session (the session must own a model
with the same hash). Limit: 3,000 per observed IP plus quote-session pair per
10 minutes. Status is
`queued | slicing | done | failed`.

### `POST /api/shipping`

Body `{ deliveryPincode, items }` (32 KiB). Rebuilds weight/value from
session-owned completed slices. Cached results avoid the paid provider; misses
have tighter per-IP+session and global provider limits. Returns a short-lived
signed estimate token bound to pincode, parcel, and amount.

### `POST /api/quotations`

Body `{ items: [{ modelId, config }], customer, shippingToken? }` (32 KiB).
Reprices entirely from database slice results, validates any signed shipping
estimate, atomically claims each model as single-use, allocates an
`RSP-<year>-<seq>` number, writes the quotation, and attempts a bounded PDF.
Client totals are ignored.

- per-IP limit: 5/10 minutes
- cross-IP circuit breaker: 200 validated checkout attempts/day
- `201 { number, accessToken, pdfUrl, whatsappUrl }`
- the 256-bit `accessToken` is returned once; only its SHA-256 verifier is stored
- `409 MODEL_ALREADY_SUBMITTED`, `409 SHIPPING_STALE`, `409 NOT_SLICED`, or
  `503 CHECKOUT_CAPACITY_REACHED`

## Quotation capability flow

The browser navigates to `/quotation/:number#token=<capability>`. URL fragments
do not reach HTTP servers/logs. Client code immediately calls:

### `POST /api/quotations/:number/access`

Body `{ token }` (4 KiB), same-origin and limited to 10/IP/15 minutes. A valid
capability sets a per-quotation `HttpOnly`, `SameSite=Strict`, host-only cookie
(`Secure` and `__Host-` prefixed in production) and returns `{ ok: true }`. The
fragment is then removed from history. Capabilities/cookies expire 30 days after
quotation creation.

### `GET /api/quotations/:number/pdf`

Streams a PDF for a valid quotation cookie or admin session. Limit:
30/IP/10 minutes; maximum file size 20 MiB; response is private/no-store. Query
parameters never grant quotation access.

Unknown number, invalid/expired access, and missing PDF deliberately share the
same 404 for non-admin callers.

## Contact and health

### `POST /api/contact`

Body `{ name, email, subject, message }` (8 KiB). Validates allowlisted subjects,
lengths and email shape, and normalizes control characters in the name, email,
and subject fields used in outbound mail headers. It then sends through Resend
with a 10-second upstream timeout. Limit: 5/IP/10 minutes.

### `GET /api/health`

Returns `{ ok, db, worker }`; 200 only when the migrated database answers,
otherwise 503. `worker` reports whether the worker heartbeat is fresh. Checks
are coalesced/cached briefly to avoid turning health traffic into a database
amplification path.

## Showcase

### `GET /api/showcase`

The admin-curated list of recent prints, in display order. Public and briefly
cacheable, like `/api/catalog`.

### `GET /api/showcase/:id/photo`

Streams one showcase photo from `UPLOAD_DIR/showcase`. Deliberately public and
`immutable`-cacheable — these are images the admin chose to publish, and the
bytes at an id never change because a re-upload gets a new id. The id must
appear in the saved showcase, so an arbitrary UUID cannot probe storage.

## Admin

The edge proxy is an outer gate; every authenticated admin API independently
verifies the signed admin session. Sensitive responses are
private/no-store/noindex.

- `POST /api/admin/login` — `{ password }` (4 KiB), bcrypt checks admitted
  through a five-second database-held lease; limits are 5/IP/15 minutes
  and 25 syntactically valid failed password checks/15 minutes across all IPs.
  Malformed/oversized input is rejected before that global account budget.
  Successes and attempts that cannot acquire the bcrypt lock are refunded. Sets
  the 12-hour admin cookie.
- `POST /api/admin/logout` — clears the cookie.
- `PATCH /api/admin/quotations/:id` — `{ status, note? }` (8 KiB), records
  history. Terminal statuses (`COMPLETED`, `DELIVERED`, `CANCELLED`) cannot be
  reopened because retained model files may be purged. A stale concurrent
  transition returns `409 STATUS_CONFLICT`.
- `DELETE /api/admin/quotations/:id` — deletes the row/cascades, derived PDF,
  and now-unreferenced derived model/thumbnail files.
- `GET /api/admin/quotations/export` — protected CSV export.
- `GET /api/admin/showcase` — the current showcase.
- `POST /api/admin/showcase` — raw JPEG/PNG body, 8 MiB cap. Identified by
  structure rather than declared Content-Type and re-emitted without its
  metadata containers (EXIF, including GPS), then stored under a server-chosen
  UUID. Returns `{ id, photoExt }`; the caller describes it with `PUT`.
- `PUT /api/admin/showcase` — replaces the whole ordered list (64 KiB).
  Normalized on save, so entries that cannot address a real photo are dropped.
  Photos left unreferenced are deleted, which is how removal works.
