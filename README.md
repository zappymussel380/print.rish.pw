# print-farm — Instant 3D-Printing Quotation System

A self-hosted 3D-printing quotation app for your own print shop. Customers
upload STL / 3MF / OBJ / AMF models, every model is **actually sliced** with
OrcaSlicer using your printer's profiles (no mathematical estimation), and they
get a live, itemised quote they can tweak and submit. Submitting generates a
PDF and hands off to WhatsApp. Includes marketing pages and a
password-protected admin dashboard.

The image ships with no shop data: no printer, brand, contact details or
addresses. You choose the printer (any of OrcaSlicer's 300+ single-nozzle
printers, or upload your own OrcaSlicer presets), and the shop takes no quotes
until one is set up.

> Forked from [print.rish.pw](https://github.com/zappymussel380/print.rish.pw).
> **Only the code is MIT licensed** (see `LICENSE`).

## Run your own print shop

Deploy it like any other self-hosted image — one container, one data folder,
set up in the browser:

```bash
mkdir print-farm && cd print-farm
curl -fsSLO https://raw.githubusercontent.com/mokshmridul/print-farm/main/docker-compose.yml
docker compose up -d
docker compose logs | grep "setup code"
```

Open `http://<this computer>:7654/admin`, enter the setup code, create the
admin password, and the setup tour walks you through your printer (any of
OrcaSlicer's 360+, or your own presets), filaments and shop details.
Everything is kept in `./data`. Update with `docker compose pull && docker
compose up -d` (the database is backed up first). It serves plain HTTP on
:7654; put your reverse proxy or Cloudflare Tunnel in front for HTTPS and tell
the shop about it in admin → Settings → Server. See
[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## What's inside

| Area | Tech |
| --- | --- |
| Web (pages + API) | Bun server, server-rendered HTML, TypeScript, small bundled client scripts |
| 3D preview | three.js (client-only) |
| Slicing worker | OrcaSlicer 2.5.3 headless, on Node, with a job queue in SQLite |
| Data | SQLite (one file, WAL): records, job queue, rate limits, cache |
| PDF | @react-pdf/renderer |
| Deploy | One image: nginx · web · worker under s6-overlay; everything durable in `/data` |

## Repository layout

```
print/
├── apps/server/     Bun server: API routes (app/api), pages, client scripts, lib
├── apps/worker/     slicing worker: OrcaSlicer runner, thumbnails, retention, profiles
├── packages/
│   ├── db/          SQLite access, migrations, the job queue
│   ├── shared/      catalog, pricing engine, zod schemas, helpers
│   └── geometry/    STL/3MF/OBJ/AMF parser (bbox, volume, triangle soup)
├── docker/          the image: Dockerfile, s6 services + scripts (rootfs/), nginx site config
└── docs/            architecture, install, deploy, env, db, api, pricing, …
```

## Quick start (development)

```bash
pnpm install --frozen-lockfile                 # Node.js >= 24, Bun >= 1.4
DATABASE_PATH=./.data/print.sqlite bun packages/db/src/cli.ts packages/db/migrations
cd apps/server && DATABASE_PATH=../../.data/print.sqlite bun --watch index.ts   # :3001
pnpm -r test                                    # bun test in every package
```

Slicing needs OrcaSlicer and its sandbox, so run the real thing as the image:
`docker build -f docker/Dockerfile -t ghcr.io/mokshmridul/print-farm:latest .`
builds it; `docker compose up -d` then starts it on port 7654.

See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) to run a shop and
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for reverse proxies and production.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — how the pieces fit together
- [Self-hosting](docs/SELF-HOSTING.md) — compose file, first run, updates, rollback
- [Deployment](docs/DEPLOYMENT.md) — production, proxy topology, the VPS edge
- [Environment](docs/ENV.md) — every variable
- [Database](docs/DATABASE.md) — schema and migrations
- [API](docs/API.md) — endpoint reference
- [Pricing](docs/PRICING.md) — how quotes are computed and how to change rates
- [Orca profiles](docs/ORCA-PROFILES.md) — the slicing profiles and re-flattening
- [Maintenance](docs/MAINTENANCE.md) — backups, retention, upgrades
- [Security](docs/SECURITY.md) — threat model, mitigations, residual risks
- [Hardening review](docs/HARDENING.md) — independent findings and remediation status
