# Install (development)

## Prerequisites

- Node.js 24 or newer, Bun 1.4 (<https://bun.sh>), and pnpm 11 (`corepack enable`)
- Docker and Docker Compose v2 for the hardened slicing worker (optional for UI/API work)
- The hardened worker container for real slicing; UI/API work can run web-only

## 1. Install dependencies

```bash
pnpm install --frozen-lockfile
```

## 2. Database

There is no database service to start: the app uses one SQLite file, created by
the migrate step below. Pick a path outside the repository's tracked files, for
example `./.data/print.sqlite` (git-ignored).

## 3. Configure the web app

Next loads environment files from `apps/web`, so create
`apps/web/.env.local` for local web development:

```dotenv
APP_ORIGIN=http://localhost:3000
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
`apps/web/.env.local`; doubling is only needed for the production Compose
`.env` interpolation path. `APP_ORIGIN` must be local HTTP or CSRF and cookie
behavior will not match the development URL.

Optional business/provider variables are listed in [ENV.md](ENV.md).

## 4. Apply migrations

```bash
DATABASE_PATH=$PWD/.data/print.sqlite pnpm db:migrate
```

Schema changes are new numbered files in `packages/db/migrations/`; see
[DATABASE.md](DATABASE.md#migrations).

## 5. Run web-only development

The API is a separate Bun server; the Next dev server forwards `/api` to it, so
the browser still sees one origin. Bun reads `.env.local` from its working
directory, so give the API the same settings:

```bash
cp apps/web/.env.local apps/server/.env.local
pnpm --filter @print/server dev   # API on :3001 (API_DEV_ORIGIN overrides)
pnpm --filter @print/web dev      # pages on :3000
```

- App: <http://localhost:3000>
- Admin: <http://localhost:3000/admin>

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
pnpm --filter @print/db studio
pnpm --filter @print/server hash-password
```

See [ORCA-PROFILES.md](ORCA-PROFILES.md) for the pinned slicer/profile workflow.
