# Progress log

For each session record: date, phase, changed files, migrations, tests actually run and outcomes, remaining work, open decisions, commit SHA (if committed). No secrets or customer data.

## 2026-12-14 — Day 1: foundation and local PostgreSQL

Branch `chore/chronexa-foundation`, base commit `5330b70`. Not committed yet (pending `/chronexa-review`). Nothing pushed or deployed.

### Environment

Linux Mint, Node v24.24.0 (local), pnpm 11.22.0, Docker 29.1.3, Compose 2.40.3. Local PostgreSQL 17 via `compose.dev.yml` (container `chronexa-db`, `127.0.0.1:5433`, volume `chronexa_pgdata`). Versions: next 16.2.2, better-auth 1.5.6, drizzle-orm 0.44.7, drizzle-kit 0.31.10, typescript 5.9.3.

### Baseline (before changes)

- `pnpm lint`: pass, 0 problems.
- `tsc --noEmit`: pass.
- `pnpm build`: pass; Better Auth warned that the GitHub/Google providers had no client ID/secret.

### Changes

- Branding: visible name changed to Chronexa in `app/layout.tsx` metadata, `config/sidebar.ts`, auth pages and components (`app/(auth)/sign-in*/page.tsx`, `app/(auth)/sign-up-2/page.tsx`, `features/auth/components/{sign-in,sign-in-brand-panel,reset-password-1,reset-password-2}.tsx`), landing navbar/footer/title, `mock-dashboard-ui.tsx`. Package renamed to `chronexa` with `"private": true`. Demo content (Discord page, landing sample data, calendar sample event, `lib/github.ts`, `CONTRIBUTING.md`) left unchanged. `LICENSE.md` untouched.
- Database: `db/index.ts` now uses `drizzle-orm/node-postgres` with one shared `pg` Pool (cached on `globalThis` outside production) and the schema attached. Exports `db` and `pool`.
- Seed: `scripts/seed-user.ts` uses the shared pool and closes it in `finally`; reads `SEED_ADMIN_NAME/EMAIL/PASSWORD`; refuses `NODE_ENV=production`, non-loopback `DATABASE_URL` hosts, and passwords under 12 characters; `--force` delete and re-insert run in one transaction; credentials are never printed. Hardcoded demo credentials removed from code, README and the sign-in form placeholders.
- Auth: new `lib/auth-providers.ts`; `lib/auth.ts` only registers an OAuth provider when both client ID and secret are set (not blank or `your-` placeholders). The sign-in page passes enabled providers to `features/auth/components/sign-in.tsx`, which hides the social buttons and divider when none are enabled. Email/password unchanged.
- Dependencies: removed `@neondatabase/serverless`; added `pg` 8.23.1 (MIT) and dev `@types/pg` 8.23.1 (MIT). New transitive packages: pg-pool, pg-protocol (1.13.0 to 1.16.1, required by pg), pg-connection-string, pg-cloudflare, pgpass, split2 (MIT/ISC). No other resolved versions changed. `@neondatabase/serverless` still appears in `pnpm-lock.yaml` only as an auto-installed optional peer of drizzle-orm; it is not imported anywhere.
- Tooling: `typecheck` script (`tsc --noEmit`); `.husky/pre-push` now runs lint, then typecheck, then build.
- Config/docs: `.env.example` (safe placeholders, OAuth blank, `POSTGRES_PASSWORD`, `SEED_ADMIN_*`), `compose.dev.yml` now tracked, `README.md` rewritten for Chronexa local setup with upstream attribution.
- Local `.env` (gitignored, not committed): `SEED_ADMIN_*` added with a randomly generated password.

### Migrations

No new migrations. Existing `0000_sparkling_ken_ellis` applied to the local dev database only (`user`, `session`, `account`, `verification`; one row in `drizzle.__drizzle_migrations`). Re-running `pnpm db:migrate` made no changes.

### Verification (after changes, actually run)

- `pnpm lint`: pass, 0 problems.
- `pnpm typecheck`: pass.
- `pnpm build`: pass, no warnings (OAuth warnings gone).
- Seed: first run created the admin; second run skipped; `--force` recreated it. Guards failed as expected: `NODE_ENV=production`, non-local `DATABASE_URL`, missing password, short password. The DB holds 1 user with a credential account and hashed password.
- HTTP smoke test against `pnpm start`:
  - unauthenticated `/dashboard`: 307 redirect to `/sign-in`
  - sign-in page renders no social buttons
  - wrong password: 401
  - correct password: 200, valid session
  - authenticated `/dashboard`: 200
  - `sign-in/social` (github): 404 `PROVIDER_NOT_FOUND`
  - sign-out: 200, then `/dashboard` redirects again
- No browser (UI) login test was run; the auth endpoints and pages were tested over HTTP.
- `pnpm audit --prod`: 74 advisories (7 critical, 39 high, 22 moderate, 6 low), all in packages that came with the starter. Main ones: next (fixed at >=16.3.6/16.4.5), better-auth (>=1.6.13), drizzle-orm (>=0.45.2), nanoid, zod, sharp, postcss, kysely. None come from `pg`. Not upgraded; this needs an approved upgrade task.
- No automated tests exist yet (no test framework).

### Remaining issues / known gaps (not fixed today)

- Security (Day 2–3):
  - public email/password sign-up is still enabled (`/api/auth/sign-up/email`, `/sign-up-*` pages)
  - no 2FA, no auth rate-limit configuration
  - default 7-day sessions
  - no roles or authorization (`auth-context` hardcodes `role: "user"`)
  - demo pages still reachable
- Dependency advisories above: an upgrade plan is needed (Next 16.2 to 16.4.x, Better Auth 1.5 to 1.6.x, Drizzle 0.44 to 0.45.x).
- `Dockerfile`/`docker-compose.yml` still pass secrets as build args; not changed today.
- `db/index.ts` throws at import if `DATABASE_URL` is unset, so builds need `DATABASE_URL` present (as before).
- Sign-in page is statically prerendered, so enabled OAuth buttons are fixed at build time.
- Node mismatch: local v24 vs Docker `node:22-alpine`. `eslint-config-next` 16.0.7 vs `next` 16.2.2.
- Existing auth tables use `timestamp` without timezone; new tables should use `timestamptz` (decide on converting the auth tables later).
- `.github/workflows/claude-review.yml` conventions conflict with Chronexa rules.
- Demo team switcher still lists "Acme Inc"/"Acme Corp." placeholder teams.

### Open decisions

- Staff and client identity: shared Better Auth `user` table with an account type, or separate tables.
- Server module location (proposed `server/core`, `server/modules`; UI in `features/`).
- Test framework (Vitest/Playwright) approval.
- Node version standard (22 vs 24).
- Demo page removal vs hiding.
- Dependency security upgrade approval.
- Business decisions 1–9 in `docs/BUSINESS_RULES.md`.

## 2026-12-14 — Day 1 (cont.): sign-in fix, open redirect, registration disabled

Same branch, not committed, nothing pushed.

### Root causes

- Credentials in the URL (`GET /sign-in?email=…&password=…`): the sign-in `<form>` had no `method`, and React never hydrated when the dev server was opened via `127.0.0.1`/LAN IP (Next 16 blocks cross-origin dev resources without `allowedDevOrigins`). The browser then did a native GET submission. On `http://localhost:3000` hydration works. The typed credentials (`admin@example.com`) were also the removed upstream demo account, which does not exist; the real login is `SEED_ADMIN_*` in `.env`.
- Open redirect: `callbackUrl` was passed to `router.push` unvalidated.
- Public registration: Better Auth `sign-up/email` was enabled and mock sign-up pages were public.

### Changes

- `features/auth/components/sign-in.tsx`: `method="post"` fallback; submit button disabled until hydration (server HTML renders it `disabled`, which also blocks Enter-key implicit submission); inline `role="alert"` error plus toast; loading state kept until navigation; `autoComplete` hints; password toggle `aria-label`; `callbackUrl` validated once and used for both email and social sign-in; "Forgot password?" link (no working flow) replaced with "contact your administrator" text.
- `lib/safe-redirect.ts` (new): `getSafeCallbackUrl` accepts only root-relative same-origin paths; rejects absolute, protocol-relative (`//x`), backslash, control-character, `/sign-in*` and `/api/*` targets; default `/dashboard`.
- `lib/auth.ts`: `emailAndPassword.disableSignUp: true` (server returns 400 `EMAIL_PASSWORD_SIGN_UP_DISABLED`). Sign-in unchanged. `trustedOrigins` unchanged (localhost only).
- `lib/auth-providers.ts`: OAuth providers get `disableSignUp: true` (not `disableImplicitSignUp`, which clients can bypass with `requestSignUp`).
- `proxy.ts`: deny by default; public pages are exact `/` and `/sign-in`; `/api/auth/*` passes through without a session lookup; `callbackUrl` now keeps the query string. Previously `startsWith("/sign-in")` also made `/sign-in-1` and `/sign-in-2` public.
- Removed mock auth pages (fake `setTimeout` submits that `console.log`ged passwords; no backend): `app/(auth)/{sign-in-1,sign-in-2,sign-up-1,sign-up-2,reset-password-1,reset-password-2}/page.tsx`, their components in `features/auth/components/` and their schemas in `features/auth/schemas/`. Recoverable from git history.
- `next.config.ts`: temporary (307) redirects to `/sign-in` for `/sign-up`, `/sign-up-1`, `/sign-up-2`, `/forgot-password`, `/reset-password`, `/reset-password-1`, `/reset-password-2`, `/sign-in-1`, `/sign-in-2`.
- `config/sidebar.ts`, `components/layout/command-search.tsx`: removed "Auth" demo page links.

### Verification (actually run, against `pnpm dev` on localhost:3000)

- `pnpm lint`: pass, 0 problems. `pnpm typecheck`: pass (after the build regenerated `.next/types`; it first failed on stale generated types for the deleted pages). `pnpm build`: pass.
- `getSafeCallbackUrl`: 19/19 cases (scratch script, not a committed test).
- HTTP (28/28 pass): unauthenticated `/dashboard`, `/users`, `/settings/account`, `/payment-transactions`, unknown path → 307 to `/sign-in?callbackUrl=…`; `/` and `/sign-in` public; all 9 removed URLs → 307 `/sign-in`; `POST /api/auth/sign-up/email` → 400 `EMAIL_PASSWORD_SIGN_UP_DISABLED` (403 with a foreign Origin), no user created; social sign-in → 404; wrong password → 401 with no cookie; `GET /api/auth/sign-in/email` → 404; valid seed login → 200 with `better-auth.session_token` (HttpOnly, SameSite, Path, Max-Age; no Secure because http); session returned on repeated requests; authenticated `/dashboard` 200 and `/sign-in` → `/dashboard`; sign-out 200 clears cookie; old cookie then invalid and `/dashboard` redirects.
- Server-rendered sign-in HTML: `<form method="post">` and submit `<button disabled>`.
- Browser (Chrome, already signed in by the user): authenticated `/sign-in?callbackUrl=//evil.example` went to `/dashboard`; session persisted across reload; session cookie not readable from page JS. The UI sign-in, invalid-credential error and UI logout were not run in the browser (the user's session was left intact and credentials were not typed by the agent).
- Database: before and after, `user` 1, `account` 1, `session` 1, `verification` 0; seed admin id, `created_at` and password-hash fingerprint unchanged. No migrations, resets or deletions.

### Remaining

- No auth rate-limit config (Better Auth's limiter is memory-only and production-only by default); no `Secure` cookie until `BETTER_AUTH_URL` is https in production.
- Better Auth origin check did not reject a cookie-less foreign-Origin `sign-in/email` (401, not 403); low risk without cookies, re-test after the Better Auth upgrade.
- No automated tests committed (framework not yet approved).
- Staff invitation / admin-created accounts and client magic links: separate modules (not started).
