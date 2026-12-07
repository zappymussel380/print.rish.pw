# print.rish.pw — Instant 3D-Printing Quotation System

A production 3D-printing quotation app - [print.rish.pw](https://print.rish.pw). Customers upload STL / 3MF / OBJ / AMF
models, every model is **actually sliced** with OrcaSlicer (Bambu Lab A1, 0.4 mm
nozzle — no mathematical estimation), and they get a live, itemised quote they
can tweak and submit. Submitting generates a PDF and hands off to WhatsApp.
Includes marketing pages and a password-protected admin dashboard.

> Part of the [rish.pw](https://rish.pw) repository. **Only the code is MIT
> licensed** — site content, photos and generated PDFs are not licensed for reuse.

## Run your own print shop

One command sets up your own copy on an x86_64 Linux server — your name, rates,
materials and contact details — with automatic HTTPS:

```bash
curl -fsSL https://raw.githubusercontent.com/zappymussel380/print.rish.pw/main/install.sh | sudo bash
```

Update later with `sudo /opt/print-shop/update.sh`. See
[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) for requirements, the HTTPS
options, updates and rollback.

## What's inside

| Area | Tech |
| --- | --- |
| API + public pages | Bun (`Bun.serve`), server-rendered HTML, vanilla TS modules |
| Quote builder + admin | Next.js 16 App Router, TypeScript, Tailwind v4 (moving to the Bun server) |
| 3D preview | three.js (dynamic, client-only) |
| Slicing worker | OrcaSlicer headless, consuming a SQLite-backed job queue |
| Data, queue, cache, rate limits | SQLite (one file, WAL) via Kysely |
| PDF | @react-pdf/renderer |
| Deploy | Docker Compose (proxy · web · worker, plus a one-shot migrate) |

## Repository layout

```
print/
├── apps/server/     Bun server: API routes, public pages, client modules
├── apps/web/        Next.js app: quote builder and admin dashboard
├── apps/worker/     queue worker: OrcaSlicer runner, thumbnails, retention
├── packages/
│   ├── db/          SQLite schema/migrations, Kysely queries, job queue, kv
│   ├── shared/      catalog, pricing engine, zod schemas, helpers
│   └── geometry/    STL/3MF/OBJ/AMF parser (bbox, volume, triangle soup)
├── docker/          Dockerfiles + nginx proxy config
└── docs/            architecture, install, deploy, env, db, api, pricing, …
```

## Quick start (development)

```bash
pnpm install --frozen-lockfile                            # Node.js >= 24 and Bun 1.4
# create apps/web/.env.local and apps/server/.env.local as in docs/INSTALL.md
DATABASE_PATH=$PWD/.data/print.sqlite pnpm db:migrate  # creates the SQLite file
pnpm --filter @print/server dev                        # API on :3001
pnpm --filter @print/web dev                           # pages on :3000, /api proxied to :3001
```

The native slicer worker should run through its hardened container, not under a
credential-bearing local user. See the install guide for end-to-end slicing.

See [docs/INSTALL.md](docs/INSTALL.md) for the full walkthrough and
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for production.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — how the pieces fit together
- [Install](docs/INSTALL.md) — local development
- [Self-hosting](docs/SELF-HOSTING.md) — one-command install, updates, rollback
- [Deployment](docs/DEPLOYMENT.md) — production, proxy topology, the VPS edge
- [Environment](docs/ENV.md) — every variable
- [Database](docs/DATABASE.md) — schema and migrations
- [API](docs/API.md) — endpoint reference
- [Pricing](docs/PRICING.md) — how quotes are computed and how to change rates
- [Orca profiles](docs/ORCA-PROFILES.md) — the slicing profiles and re-flattening
- [Maintenance](docs/MAINTENANCE.md) — backups, retention, upgrades
- [Security](docs/SECURITY.md) — threat model, mitigations, residual risks
- [Hardening review](docs/HARDENING.md) — independent findings and remediation status
- [Storage vault + LXC](docs/STORAGE_VAULT_LXC.md) — encrypted `/dev/sde1` layout and migration
