# Chronexa

Internal, self-hosted project operations system (PSA) for a single Zoho services company. Built with Next.js (App Router), TypeScript, shadcn/ui, Tailwind CSS, PostgreSQL, Drizzle ORM and Better Auth.

Chronexa is based on the MIT-licensed [shadcn-admin](https://github.com/itsnyein/shadcn-admin) starter by Nyein Phyo Aung. The original licence is kept in `LICENSE.md` and the upstream Git history is preserved.

Project requirements and engineering rules live in `docs/` and `AGENTS.md`.

## Local development

Requirements: Node.js, pnpm (version pinned in `package.json`), Docker with Compose.

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure the environment

```bash
cp .env.example .env
```

Edit `.env` and set at least:

- `POSTGRES_PASSWORD` and the matching password inside `DATABASE_URL`
- `BETTER_AUTH_SECRET` (for example `openssl rand -base64 32`)
- `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (12+ characters) for the local admin login

OAuth providers (GitHub/Google) are optional and stay disabled unless both their client ID and secret are set. Never commit `.env`.

### 3. Start local PostgreSQL

```bash
docker compose -f compose.dev.yml up -d
```

PostgreSQL 17 listens on `127.0.0.1:5433` only (loopback), with data in the `chronexa_pgdata` volume.

### 4. Apply migrations and seed the local admin

```bash
pnpm db:migrate
pnpm db:seed
```

The seed is development-only: it refuses to run when `NODE_ENV=production` or when `DATABASE_URL` is not a loopback host, and it never prints credentials. Use `pnpm db:seed -- --force` to recreate the local admin.

### 5. Run the app

```bash
pnpm dev
```

Open <http://localhost:3000> and sign in with the `SEED_ADMIN_*` values from your `.env`.

## Checks

| Command          | Description        |
| ---------------- | ------------------ |
| `pnpm lint`      | ESLint             |
| `pnpm typecheck` | TypeScript (`tsc`) |
| `pnpm build`     | Production build   |

## Database commands

| Command                   | Description                      |
| ------------------------- | -------------------------------- |
| `pnpm db:generate`        | Generate migrations from schema  |
| `pnpm db:migrate`         | Apply migrations                 |
| `pnpm db:studio`          | Open Drizzle Studio              |
| `pnpm db:seed`            | Seed local development admin     |
| `pnpm db:seed -- --force` | Recreate local development admin |

Use migrations (`db:generate` + `db:migrate`) rather than `db:push` for schema changes.

## Docker (app image)

The existing `Dockerfile`/`docker-compose.yml` from the starter still pass secrets as build arguments; this will be reworked before any production use (runtime secrets only). Do not use them for production deployments yet.
