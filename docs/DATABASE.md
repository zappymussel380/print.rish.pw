# Database

One SQLite file (`/data/db/print.sqlite`, WAL mode) on a Docker volume shared
by the api and worker containers on the same host. There is no database server,
and no Redis: the job queue and the short-lived keys (rate limits, locks,
storage reservations, caches, the worker heartbeat) are tables in the same file.

Code reaches it through `@print/db` (`packages/db`): plain SQL over Bun's
built-in `bun:sqlite` (the API server, migrations, tests) or Node 24's
`node:sqlite` (the worker bundle), with no query builder or ORM. The row types
are hand-written in
[`packages/db/src/schema.ts`](../packages/db/src/schema.ts) and the schema in
[`packages/db/migrations/`](../packages/db/migrations/).

Value conventions (applied by `packages/db/src/sqlite.ts`):

- ids are TEXT UUIDs; enums are TEXT with a `CHECK`;
- timestamps are INTEGER epoch milliseconds (UTC), returned as `Date`;
- JSON columns are TEXT, written with `json(value)` and returned parsed;
- the former `Decimal` gram/millimetre columns are REAL.

Never put the file on a network filesystem: WAL needs both processes on one
kernel.

## Money and units

- Money is integer paise (₹1 = 100 paise).
- Slice statistics are per single unit; quantity is applied only by pricing.
- Issued quotations freeze the catalog/breakdown in `pricingSnapshot`.

## Models

| Model | Purpose |
| --- | --- |
| `UploadedModel` | Session-owned upload metadata and server-derived file paths. `submittedAt` is atomically claimed once during checkout to prevent replay. |
| `SliceResult` | Versioned/format-bound slice cache, progress, bounded slicer statistics, and error state. |
| `Quotation` | Number, status, denormalized customer PII, frozen pricing, PDF pointer, SHA-256 access verifier, and capability expiry. |
| `QuotationItem` | Issued line settings/prices and links to its model/slice. |
| `StatusHistory` | Status transitions and admin note. |
| `QuotationCounter` | Transactional per-year number sequence. |
| `AppSetting` | Key-value store for admin-editable runtime settings: catalog material/colour availability, and the public "recent prints" showcase. Kept generic so an admin-managed list does not need its own table — and therefore its own privilege grant. |

Customer access tokens are never stored for new or migrated rows. `accessToken`
contains `sha256:<hex>` and `accessTokenExpiresAt` bounds verification to 30
days. The raw 256-bit capability is returned once to the browser.

## Slice cache identity

`SliceResult` remains unique on `(fileHash, settingsKey)`, but `settingsKey` is
the full artifact identity:

```text
<pipeline-version>:<format>:<material>:<layer-height-um>:<infill-pct>:<supports>
```

Format prevents valid cross-format/polyglot bytes from sharing a result.
Pipeline version invalidates results after Orca or machine/process/filament
profile changes. Colour and quantity remain excluded because they do not affect
toolpaths.

## Migrations

Migrations are numbered SQL files (`packages/db/migrations/NNNN_name.sql`).
`packages/db/src/migrate.ts` applies the pending ones in order, each in its own
`BEGIN IMMEDIATE` transaction, and records name and checksum in
`schema_migrations`; editing an applied migration is an error, not a silent
skip. Add a new file rather than editing an old one.

```bash
DATABASE_PATH=./.data/print.sqlite pnpm db:migrate     # development
docker compose restart                                 # the image migrates on every start
```

Production does not migrate from a serving process. The image's `migrate`
one-shot (Bun running `packages/db/src/cli.ts` over the `.sql` files, after a
snapshot when the image version changed) runs first, and web and worker start only after
it exits successfully.

## Queries

Queries are `sql` tagged templates run with `all`, `get` or `run`
([`packages/db/src/db.ts`](../packages/db/src/db.ts)):

```ts
const rows = all<UploadedModel>(sql`
  SELECT * FROM "UploadedModel"
  WHERE "sessionId" = ${sessionId} AND ${modelNotQuoted}
  ORDER BY "createdAt"`);
```

- every `${value}` becomes a bound `?` parameter, never SQL text; a nested
  `sql` fragment is spliced in, which is how optional clauses are built
  (`${cond ? sql`AND …` : sql.empty}`);
- `sql.in(list)` is an `IN` list (an empty list matches nothing), `sql.set(obj)`
  an `UPDATE … SET` list, `sql.id(name)` a checked, quoted identifier;
- `insert(table, row, conflict?)` and `insertReturning` write one row, leaving
  out `undefined` keys so column defaults apply;
- `run()` returns `{ changes }`, which the guarded statements check.

Both drivers are synchronous, and so is this API.

## Concurrency

Every write transaction is `BEGIN IMMEDIATE`, so two writers queue on SQLite's
lock (with a 5 s busy timeout) instead of failing on upgrade. Nested
`transaction()` calls join the outer one. A transaction body is synchronous
(an async one throws): with no `await` inside, nothing else in the process can
run on the connection mid-transaction. Rules that Postgres enforced with row
locks or role grants are written as guarded statements and tested as such: for
example, a model is deleted only `WHERE NOT EXISTS` a quotation item that
references it (`modelNotQuoted`), and a quotation status changes only if it is
still the status the admin saw.

## Jobs and short-lived keys

`packages/db/src/jobs.ts` replaces BullMQ: one `jobs` row per job, claimed with
a lease in one transaction, retried with backoff, failed (ingest) or retried
(slice) when its lease expires, and swept after its retention. FIFO order is
insertion order (`rowid`). The ingest queue's global concurrency of one is
enforced inside the claim. `packages/db/src/kv.ts` replaces the Redis keys
(`kv` for values with optional expiry, `kv_zset` for scored members).

## Backups

`docker compose exec -T print-farm print-farm backup > print-$(date +%F).sqlite`
writes a consistent snapshot (`VACUUM INTO`) while the shop keeps running.
`print-farm restore < print-….sqlite` runs `PRAGMA integrity_check` on the file
before replacing anything, pauses web and worker meanwhile, keeps the database
it replaces in `data/backups/`, and migrates the snapshot. See
[MAINTENANCE.md](MAINTENANCE.md). Admin → Settings → *Backup & restore* does
the same from the browser (the database restore goes through the container's
root `restore` service), and also backs up settings, presets, server settings
and customer files, as one `.tar` bundle or part by part.

## Moving from PostgreSQL

Older installs kept their data in PostgreSQL. `packages/db/src/pg-import.ts`
(with [`scripts/pg-export.sh`](../scripts/pg-export.sh)) imports an export of
every application table in one transaction, reads every row back and compares
it column by column, and checks foreign keys before committing:
`bun packages/db/src/pg-import-cli.ts <export dir>` with `DATABASE_PATH` set,
on a freshly migrated database.

## PII

Customer fields are denormalized on `Quotation`; there is no account/customer
table. The daily worker deletes terminal quotation rows, their cascaded items
and history, PDFs, and now-orphaned models after the
`QUOTATION_RETENTION_DAYS` threshold (90 days by default and at most).
Non-terminal quotations remain until the operator closes or cancels them.
Treat the database file, its backups and any exports as sensitive PII.
