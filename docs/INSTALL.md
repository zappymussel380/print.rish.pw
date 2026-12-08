# Install (development)

## Prerequisites

- Node.js 24 or newer, Bun 1.4 (<https://bun.sh>), and pnpm 11 (`corepack enable`)
- Docker and Docker Compose v2 for the hardened slicing worker (optional for UI/API work)
- The hardened worker container for real slicing; UI/API work can run without it

## 1. Install dependencies

```bash
pnpm install --frozen-lockfile
```

## 2. Database

There is no database service to start: the app uses one SQLite file, created by
the migrate step below. Pick a path outside the repository's tracked files, for
example `./.data/print.sqlite` (git-ignored).

## 3. Configure the server

Bun reads `.env.local` from its working directory, so create
`apps/server/.env.local`:

```dotenv
APP_ORIGIN=http://localhost:3001
DATABASE_PATH=/absolute/path/to/print.rish.pw/.data/print.sqlite
SESSION_SECRET=<output-of-openssl-rand-hex-32>
ADMIN_PASSWORD_HASH=<single-dollar-bcrypt-hash>
```

Generate values without putting the plaintext admin password in argv:

```bash
openssl rand -hex 32
pnpm --filter @print/server hash-password
```

The password helper requires at least 12 characters and at most 72 UTF-8 bytes.
Do not double `$` in
`apps/server/.env.local`; doubling is only needed for the production Compose
`.env` interpolation path. `APP_ORIGIN` must be local HTTP or CSRF and cookie
behavior will not match the development URL.

Optional business/provider variables are listed in [ENV.md](ENV.md).

## 4. Apply migrations

```bash
DATABASE_PATH=$PWD/.data/print.sqlite pnpm db:migrate
```

Schema changes are new numbered files in `packages/db/migrations/`; see
[DATABASE.md](DATABASE.md#migrations).

## 5. Run the server

One Bun process serves every page and the API (`PORT` overrides 3001). The
client modules are bundled in memory at startup, so `--watch` picks up page,
style and script changes on restart.

```bash
pnpm --filter @print/server dev
```

- App: <http://localhost:3001>
- Admin: <http://localhost:3001/admin>

Uploads and UI/API work without Orca, but slice jobs stay queued. Do not run the
worker casually under your login: it fails closed when it cannot isolate Orca
from credentials. `ALLOW_INSECURE_SLICER=true` is an explicit local-only escape
hatch and gives hostile native code access to worker credentials/uploads.

For end-to-end slicing, configure the production-style root `.env` and run the
hardened Compose stack:

```bash
docker compose up -d --build
```

Then use the private compose proxy on port 8080. See
[DEPLOYMENT.md](DEPLOYMENT.md).

CI also drives the complete HTTP funnel with a source-run worker and fixed
synthetic measurements. `STUB_SLICER=true` is restricted to an explicit
development/test process, is refused in production, and must point only at
a disposable database file because its rows share the normal slice cache. It is not a substitute for a real Orca smoke test.

## Useful commands

```bash
pnpm build
pnpm test
pnpm typecheck
pnpm audit
pnpm --filter @print/server hash-password
```

See [ORCA-PROFILES.md](ORCA-PROFILES.md) for the pinned slicer/profile workflow.
