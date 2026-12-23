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

## 2026-12-14 — Day 2: Dynamic role and permission management (RBAC)

Branch `feature/dynamic-permissions`, base `71b0679`. Not committed, nothing pushed. Plan and decisions approved by the user (Super Admin held only by the seeded account; archive instead of delete; core modules roles/employees/modules/audit/settings; Vitest + `chronexa_test`; `server-only`).

### Phase 1 — schema, migration, registry, bootstrap, test harness (done)

- Dependencies: `server-only` 0.0.1 (MIT), dev `vitest` 4.1.12 (MIT; v5 rejected because Better Auth's optional peer wants ≤4 and v5 wants `@types/node` ≥22). `pnpm peers check`: no issues.
- Schema: `server/modules/access/schema.ts` (`role`, `role_permission`, `employee`, `module_setting`, enums `access_scope`, `employee_status`), `server/core/audit/schema.ts` (`audit_log`). Better Auth tables untouched; `drizzle.config.ts` and `db/index.ts` load all three schema files.
- Migration `0001_rbac_access_control.sql`: generated tables/indexes plus hand-written triggers (`audit_log_append_only`, `role_guard`, `role_permission_guard`, `employee_guard`) and seed roles (Super Admin protected; Admin, Manager, Developer presets). Additive only.
- Registry: `server/core/registry/` (types, validation, enabled-module resolution, modules `roles`, `employees`, `modules`, `audit`, `settings`).
- Bootstrap: `server/modules/access/bootstrap.ts` + `pnpm access:bootstrap` (local only, idempotent, advisory-locked, audited).
- `scripts/seed-user.ts --force` now resets the password in place instead of deleting/recreating the user.
- Test harness: `vitest.config.mts`, `test/` (DB name must be exactly `chronexa_test`, loopback, differs from `DATABASE_URL`; checked again with `current_database()` before any truncate; global setup recreates the test DB, applies all migrations and checks seed roles equal `DEFAULT_ROLES`). `.env` gained `DATABASE_URL_TEST` (local only).
- Dev database: `pnpm db:migrate` applied 0001; `pnpm access:bootstrap` run twice (created, then "already bootstrapped"). `user`, `account`, `session`, `verification` row hashes identical before and after.
- Checks: `pnpm test` 60/60, `pnpm lint` clean, `pnpm typecheck` clean.

### Phase 2 — authorization engine and dashboard gate (done)

- `server/core/authz/`: `errors.ts` (typed `AppError` codes → HTTP status), `actor.ts` (`loadActor`: user → employee → role → grants → enabled modules; no cross-request cache), `authorize.ts` (`authorize`/`can`/`grantOf`, fail-closed decision order), `scope.ts` (`scopeWhere`: own / own OR assigned / none), `fields.ts` (`canField`, `maskFields`, `assertWritableFields`, `assertQueryableFields`), `escalation.ts` (`actorHolds`, `grantsBeyondActor`, `grantableKeys`), `current-actor.ts` (`getActor` memoised per request, `requireStaffPage`, `requirePagePermission`), `client-permissions.ts` (UI snapshot). All except `errors.ts` import `server-only`; `errors.ts` only defines error classes and is safe in shared code.
- `app/(dashboard)/layout.tsx` now requires an active employee with an active role (else `/no-access`, new page with a sign-out button) and provides `contexts/permissions-context.tsx`. `lib/session.ts` removed (only the layout used it). `auth-context` no longer invents `role: "user"`; `lib/types.ts` `User.role` removed and nav items gained an optional `permission`.
- Tests: `test/test-registry.ts` (test-only module with own/assigned/all scopes, prerequisites, a dependency and financial/internal field groups). `pnpm test` 98/98. Mutation check: disabling the prerequisite and module-disabled rules made 5 tests fail; restored.
- Dev server smoke (own `pnpm dev`, user's server was stopped): seeded admin signs in, `/dashboard` and `/settings` 200.

### Phase 3 — services, audit, Server Actions (done)

- `server/modules/access/`: `validation.ts` (zod), `grants.ts` (registry validation of a grant set: registered keys, allowed scopes, prerequisites at ≥ scope, field edit replaces read; diff), `repository.ts` (row locks, member counts, unique keys, last-administrator check under an advisory lock), `role-service.ts` (list, get, create, duplicate, update with optimistic version, activate/deactivate, archive/restore), `assignment-service.ts` (list employees within `employees.view` scope, assignable roles, `assignRole`), `module-service.ts` (list, enable/disable; core modules locked), `actions.ts` (Server Actions).
- `server/modules/audit/`: `service.ts` (list within `audit.view` scope, role history incl. assignments, field masking by entity type, CSV export within `audit.export` scope with formula-injection protection; exports are audited), `actions.ts`.
- `server/core/action-result.ts` (uniform `ActionResult`, generic message for unexpected errors), `server/core/service-utils.ts` (input parsing, Postgres error translation, audit context).
- Escalation rules enforced in services: no grants beyond your own (keys or scope), no editing your own role, no editing roles wider than yours, no assigning roles wider than yours, no changing employees whose current role is wider than yours, Super Admin role immutable and unassignable, protected account unchangeable.
- Tests: 183/183 (`role-service`, `assignment-service`, `module-service`, `audit-service`, `concurrency`, `actions` added). Concurrency: archive or deactivate racing an assignment (25 rounds) never leaves an employee on an archived/inactive role; same-version edits, same-name creates and double assignments each produce exactly one success and one CONFLICT. Mutation check: removing the self-assignment and grant-subset checks failed 4 tests; restored.
- `pnpm lint` and `pnpm typecheck` clean.

### Phase 4 — admin UI and demo cleanup (done)

- Removed unused starter demo routes and their feature folders: ai-chat, calendar, chats, dashboard2, discord, help-center, kanban, mail, payment pages, pricing, tasks, users, settings/billing, and the internal-server-error and maintenance-error pages. Before removal I checked for cross-references; the only ones were sidebar and command-search entries, which were removed too. These routes now return 404. `/users` redirects to `/admin/employees`.
- Navigation: `config/sidebar.ts` has the groups Overview, Administration (Roles, Employees, Modules, Audit log, each with its `permission`) and Account. `lib/nav-filter.ts` filters the sidebar, and command search is built from the filtered sidebar. Billing and "New Team" were removed from the profile menu. `/dashboard` is now a welcome page listing the admin areas the user can open.
- Pages under `app/(dashboard)/admin/`, each checking its own permission on the server:
  - `roles`: list with Current/Active/Inactive/Archived filters, search, and Duplicate / Activate / Deactivate / Archive / Restore with confirmation.
  - `roles/new`.
  - `roles/[roleId]`: tabs Permissions, Members and History.
  - `employees`: search, pagination, protected badge, Change role dialog.
  - `modules`: core switches locked; confirmation lists dependent modules.
  - `audit`: action and UTC date filters, expandable before/after, CSV export.
- Components are in `features/access/components/` and helpers in `features/access/lib/`. The role editor:
  - adds missing prerequisites and narrows dependent permissions automatically;
  - only offers scopes and fields the editor can grant;
  - shows a change summary before saving;
  - handles optimistic-version conflicts with a reload prompt.
    The page derives button states from `roleCapabilities()` / `changeableEmployees()`; these are hints only, and the services re-check every rule.
- Checks: `pnpm lint` clean, `pnpm build` OK, `pnpm typecheck` clean, `pnpm test` 189/189.

### Phase 5 — verification and docs (done)

- HTTP role checks used a production build on port 3100 pointed at `chronexa_test`, seeded with synthetic users and a random password kept in the scratchpad. The dev database was not used. 59/59 passed:
  - anonymous → `/sign-in`;
  - Super Admin and Admin → all admin pages 200;
  - Manager → roles, employees and audit 200; `roles/new` and `modules` → `/forbidden`; no create or archive controls in the HTML; audit page in "own" mode;
  - Developer → admin pages `/forbidden`, dashboard and settings 200;
  - user without an employee record, and inactive employee → `/no-access`;
  - removed demo routes 404, `/users` redirects, sign-up rejected (400);
  - unknown or malformed role IDs → 404.
- Browser check on the same test server as the synthetic Super Admin:
  - roles list;
  - role edit: ticking Create auto-ticked View, the summary dialog appeared, and the save was recorded in the role's History tab;
  - Change role on the employees page (toast, table refreshed; the protected account had no button);
  - modules page with core switches locked;
  - audit log with an expanded before/after entry.
    No console errors.
- Dev database after all phases: `user` 1, `account` 1, `session` 1, `verification` 0, row hashes identical to the post-migration snapshot. Two migrations applied. No resets, deletions or destructive operations.
- Docs: `docs/PERMISSIONS.md` (model, catalogue, scopes, decision order, escalation rules, field access, how to add a module). `.env.example` has a `DATABASE_URL_TEST` placeholder.
- Background servers started for verification (dev on 3000, test server on 3100) were stopped.

### Phase 6 — security hardening after the independent audit (done)

Fixes approved after the audit (findings 2–9, 12, 13):

- **Database runtime privileges (finding 2):**
  - New [docs/DATABASE.md](DATABASE.md): two roles, `chronexa_owner` for migrations and `chronexa_app` for the running application. Neither is a superuser, and the runtime role owns nothing.
  - New `db/provisioning/runtime-privileges.sql`: idempotent grants that are never run automatically.
  - `drizzle.config.ts` uses `DATABASE_MIGRATION_URL` when set and falls back to `DATABASE_URL`, so local development is unchanged.
  - New variables are documented in `.env.example`. No provisioning commands were run.
- **TRUNCATE blocked (finding 3):** new additive migration `0002_rbac_hardening.sql` adds statement triggers `*_no_truncate` on `audit_log`, `employee`, `role` and `role_permission`. The existing `UPDATE`/`DELETE` protections are unchanged. Test cleanup now truncates in one transaction with `SET LOCAL session_replication_role = replica`, after checking `current_database()` on that same connection.
- **Assignment race (finding 4):** `0002` replaces `chronexa_employee_guard()` with the same rules plus `FOR SHARE` on the role lookup. It was proven with two-connection tests in both orders, for both deactivation and archive.
- **Audit IP (finding 5):** new `server/core/request-ip.ts`. `X-Forwarded-For` is used only when `TRUSTED_PROXY_HOPS` is set, taking the entry that many places from the right and validating it as an IP address. Otherwise no IP is recorded, because Next.js exposes no connection address to Server Components or Server Actions. `X-Real-IP` is no longer used.
- **HTTP security tests (finding 6):** `pnpm test:http` builds the app and runs `test/http/security.test.ts` against `next start` on `127.0.0.1:3100` with `chronexa_test`. It uses synthetic users and a random in-memory password, refuses a busy port, and checks via a synthetic sign-in that the server is on the test database.
- **Unregistered grants kept (finding 7):** saving a role keeps stored grants of unregistered modules. Duplicating a role copies registered grants only. The editor's notice was updated.
- **Escalation checks at save time (finding 8):**
  - New `lockActor()`: every role and assignment change re-reads the actor inside its transaction, locks their employee row, role row and module switches, and re-checks its own permission.
  - New or widened grants must belong to an enabled module; existing grants are kept.
  - `grantableKeys()` skips disabled modules.
- **Member counts (finding 9):** shown only with `employees.view` at the All scope. That applies to the roles list column, the role page header, the Members tab, and the deactivate/archive conflict message.
- **Docs (findings 12, 13):** the unused-dependency list is corrected (below). PERMISSIONS.md and DATABASE.md describe what the triggers do and do not protect against (superuser, table owner).

Verification (2026-12-14):

- `pnpm test`: 17 files, 235/235 passed. New tests:
  - `db-hardening.test.ts`: TRUNCATE blocked on 4 tables; the runtime role allowed only what the app needs (9 operations OK) and denied 12 bypasses with 42501; 4 two-connection races.
  - `hardening.test.ts`: unregistered grants kept; member-count visibility; stale-actor revocation, scope narrowing, deactivation and assignment; lock held until commit; disabled modules.
  - `request-ip.test.ts`: header trust, spoofing and normalisation.
- Mutation check: removing `FOR SHARE` from the trigger and the in-transaction actor reload made 9 of the new tests fail; files were restored byte-for-byte.
- `pnpm test:http`: 87/87 passed in 28 s:
  - anonymous visitors (14);
  - page access for six roles across 8 pages (48);
  - what each role sees (5);
  - direct URL access (4);
  - removed demo routes (9);
  - public registration (1);
  - sessions: tampered cookie, sign-out reuse, sign-in redirect (3);
  - permission changes on the next request: revoked grant, changed role, deactivated employee (3).
- `pnpm lint` clean, `pnpm typecheck` clean, `pnpm build` OK (same route list; no demo routes), `git diff --check` clean, and no trailing whitespace in new files.
- Dev database: `session` has one more row than before this pass. It was created by a browser sign-in to the user's own `next dev` server, not by these tests.

Migration 0002 applied to the development database (2026-12-14, approved):

- Backup first: `pg_dump --format=custom` from the `chronexa-db` container, stored outside the repository in a directory with mode `700` and a file with mode `600`. `pg_restore --list` reads it and shows data for all 10 tables.
- Target verified before migrating: database `chronexa` on `127.0.0.1:5433` (the local container), not `chronexa_test`; `DATABASE_MIGRATION_URL` not set; `NODE_ENV` not production.
- `pnpm db:migrate` applied 0002. Migrations are now 3, and the stored hash of 0002 matches the file.
- Catalog check (`pg_trigger`): 8 enabled triggers, namely the 4 row-level guards from 0001 and the statement-level `audit_log_no_truncate`, `employee_no_truncate`, `role_no_truncate` and `role_permission_no_truncate`. Functions: `chronexa_audit_log_append_only`, `chronexa_block_truncate`, `chronexa_employee_guard` (now with `FOR SHARE`), `chronexa_role_guard`, `chronexa_role_permission_guard`.
- Data preserved. Row counts and row hashes are identical before and after for `user` (1), `account` (1), `session` (2), `verification` (0), `employee` (1), `role` (6), `role_permission` (33), `module_setting` (0) and `audit_log` (5).
- Running `pnpm db:migrate` a second time changed nothing: the snapshot is identical and there are still 3 migrations.
- No production provisioning commands were run.

### Remaining (RBAC)

- 2FA step-up for sensitive changes (D13) is not implemented.
- REST and MCP adapters are not built; they must call the same services.
- Employee records are only created by the bootstrap. Staff invitation and employee CRUD are a separate module.
- No display timezone is configured; all times show in UTC.
- The settings pages (profile, account, appearance, notifications, display) are still the starter's personal-preference forms. They are not connected to `settings.*`, and company settings do not exist yet.
- `pnpm test` and `pnpm test:http` are not part of `.husky/pre-push` or CI. They need the local test database (and a build), so they are manual steps.
- Production bootstrap procedure, 2FA, field-level protection in business modules, personal settings and minor helper duplication are separate tasks. Dependency upgrades: done in the security upgrade below.
- ~~Better Auth's own rate limiter and session `ip_address` read client-supplied forwarding headers by default.~~ Resolved in the security upgrade below (`TRUSTED_PROXY_IPS`).
- Unused dependencies still in `package.json` (kept for a separate dependency review; not removed in this security patch):
  - `@dnd-kit/core`, `@dnd-kit/modifiers`, `@dnd-kit/sortable`, `@dnd-kit/utilities`: only used by the removed kanban demo.
  - `@tanstack/react-table`: only used by the removed demo tables.
  - `zustand`: only used by removed demo stores.
  - `nanoid`: only used by removed demo code (upgraded to 5.1.16 for its advisories, still unused).
  - `embla-carousel-react`: unused since `components/ui/carousel.tsx` was removed in the security upgrade.
  - `thinking-orbs`: only used by the removed AI chat demo.

  Starter helpers with no remaining importers: `lib/export-data.ts`, `lib/format-message-time.ts`, `hooks/search-params.ts` and `hooks/use-keyboard-shortcuts.ts` (`hooks/use-debounced-callback.ts` was removed in the security upgrade). `recharts` is still used by `components/ui/chart.tsx`. `react-dom` is used implicitly by Next.js.

- RBAC (phases 1–6) approved as final on 2026-12-14. Nothing committed or pushed yet. Employee Management not started.

## Dependency security upgrade (branch `fix/security-dependencies`, 2026-12-15)

Approved after a read-only review. Details, audit tables, proxy configuration and limitations: [SECURITY.md](SECURITY.md).

Done:

- **Dependencies:**
  - next 16.2.2 → 16.4.6 and eslint-config-next 16.0.7 → 16.4.6;
  - better-auth 1.5.6 → 1.7.30;
  - drizzle-orm 0.44.7 → 0.45.4 and drizzle-kit 0.31.10 → 0.31.11;
  - zod 4.3.6 → 4.6.7 and nanoid 5.1.7 → 5.1.16;
  - tsx 4.21.0 → 4.23.16 (dev).
  - Transitive packages refreshed within their ranges, plus one `browserslist` override.
  - React and React DOM stay on 19.2.0. No beta versions and no force fixes.
  - `pnpm audit`: 97 findings → 1 moderate. `pnpm audit --prod`: 74 → 1 moderate. The remaining one is GHSA-67mh-4wv8-2f99, esbuild via drizzle-kit, development only; accepted until drizzle-kit 1.0 is stable.
- **Lint (react-hooks 7.1 `set-state-in-effect`):** 8 starter components fixed without disabling the rule. `components/ui/carousel.tsx` and `hooks/use-debounced-callback.ts` removed (no references).
- **Trusted proxy:** `TRUSTED_PROXY_HOPS` replaced by `TRUSTED_PROXY_IPS`, a validated list of addresses and CIDR ranges.
  - One rule (`server/core/trusted-proxy.ts`) feeds the audit log, Better Auth session IPs and rate limiting. `X-Forwarded-For` is walked from the right; forwarding headers are ignored when the setting is unset.
  - The auth route passes the resolved IP in an internal header after deleting any client copy, and returns 403 `CLIENT_IP_UNAVAILABLE` behind a proxy when no IP resolves.
  - A startup check (`instrumentation.ts` → `server/core/startup-check.ts`) refuses unsafe production configuration.
- **Rate limiting:** Better Auth's limiter, stored in PostgreSQL, enabled in every environment. Sign-in is limited to 5 per 60 s per IP (`AUTH_SIGN_IN_MAX_ATTEMPTS`, `AUTH_SIGN_IN_WINDOW_SECONDS`).
  - Additive migration `0003_auth_rate_limit.sql` (`rate_limit` table and index).
  - Runtime grants added; `test/db.ts` truncates the table.
- **Auth settings:** sign-up stays disabled; account linking disabled; Secure cookies whenever `BETTER_AUTH_URL` is https; `trustedProxyHeaders` off; social providers unchanged (disabled without credentials). Existing users, password hashes and sessions are compatible.
- **Docker:**
  - no secret build arguments; secrets only at runtime (`env_file`);
  - `.dockerignore` excludes `.env*`, keys, dumps, backups, tests and docs, including nested test files;
  - compose binds the port to 127.0.0.1 and runs read-only, `cap_drop: ALL`, `no-new-privileges`, on an internal network.
  - `pnpm build` and the image build need no secrets (`db/index.ts` uses a placeholder pool during `next build`).
- **Docs:** new `docs/SECURITY.md`; `DATABASE.md`, `PERMISSIONS.md` and `.env.example` updated.

Verification (2026-12-15):

- `pnpm test`: 290/290.
  - 212 original tests unchanged.
  - The 23 `request-ip` cases were rewritten for `TRUSTED_PROXY_IPS`, now 32.
  - 46 new tests in `trusted-proxy` and `auth-config`.
- `pnpm test:http`: 101/101, the original 87 unchanged plus 14 new in `auth-hardening`:
  - spoofing and 403 cases;
  - 401×5 then 429;
  - per-IP buckets;
  - persistence across a second server process;
  - session IP and cookie flags;
  - social sign-in and sign-up rejected.
- `pnpm lint`, `pnpm typecheck`, `pnpm build` and `git diff --check` all clean.
- Headless Chrome against the test server: 40/40 with no console errors.
- Docker image (classic builder): no secrets, `.env` files or development tooling. It refuses unsafe configuration. Secure cookie, logout, rate limit and container-restart persistence all verified. The temporary image was removed afterwards.

Migration 0003 applied to the development database (2026-12-15, approved):

- **Target confirmed:** database `chronexa` on `127.0.0.1:5433` (the local container), not `chronexa_test`; `DATABASE_MIGRATION_URL` and `NODE_ENV` not set.
- **Backup:** `pg_dump --format=custom` to `~/chronexa-backups/` (directory mode 700, file mode 600, outside the repository). It was restored into a temporary database; row counts matched the live database and the temporary database was dropped.
- **Counts before and after, identical:** user 1, account 1, session 2, employee 1, role 8, role_permission 37, audit_log 9, module_setting 0.
- **Applied:** `pnpm db:migrate` applied 0003, giving 4 migrations. A second run applied nothing. `pnpm db:generate` reports no drift. `rate_limit` exists with its unique key and index.
- **`.env` compatibility:** no `TRUSTED_PROXY_HOPS` to remove; `TRUSTED_PROXY_IPS` correctly unset locally; `BETTER_AUTH_URL` is loopback http; the secret length meets the production minimum. Nothing in `.env` was changed.
- **`pnpm dev`, checked with headless Chrome and HTTP:**
  - the startup log reports local direct mode;
  - Super Admin signs in through the form and reaches the dashboard;
  - the roles list, a role's detail page, the new-role form (not submitted), employees and the audit log all load;
  - logout ends the session;
  - sign-up is rejected (400);
  - 401×5 then 429, also for the correct password and with spoofed headers; the counter row is in `rate_limit`;
  - sign-in works again after the window;
  - no console errors.
  - Both pre-existing sessions remain in the database. They were not opened from a browser, because the Chrome extension was not connected.

Pending (not started; separate approval):

- Install Docker Buildx and verify the exact committed `Dockerfile`. This time the image was built with the classic builder from a scratch copy without its BuildKit cache line.
- Appearance settings form: with the theme on "system", saving fails with "Please select a theme" (pre-existing).
- Production bootstrap procedure.
- Two-factor authentication (also the basis for per-account lockout).
- Unused dependency cleanup (list above, plus `embla-carousel-react`).
- Field-level permissions in future business modules.
- Upgrade drizzle-kit to 1.0 once stable to clear the last esbuild advisory.

Nothing committed or pushed. Employee Management not started.

## Employee Management (branch `feature/employee-management`, 2026-12-15)

Working rule from this date: Claude does not run builds, tests, lint, typecheck, audits or database commands (`.claude/skills/manual-verification-only/SKILL.md`). The user runs them and reports results here.

Implemented (details: [PERMISSIONS.md](PERMISSIONS.md), [DATABASE.md](DATABASE.md), [SECURITY.md](SECURITY.md)):

- **Employees module actions:** `create`, `update`, `invite`, `deactivate`, `activate`, `view_activity` added to `view` and `assign_role`. No seeded role receives them.
- **Create with invitation:** new employees start `invited` with no password; a single-use, hashed, expiring invitation is emailed (fragment link). Resend (new token, old revoked), cancel, 5 sends per employee per hour.
- **Public acceptance:** `/invite` page plus `POST /api/invitations/preview` and `/accept` (same-origin JSON, trusted-proxy IP required, per-IP rate limits, no-store). Acceptance sets the password, activates the employee, and signs nobody in.
- **Profile and status:** edit name and professional profile (job title, department, phone, employee code, start date); email editable only while invited. Deactivate deletes all sessions and revokes the open invitation; activate returns to `active`, or `invited` if no password was ever set. Optimistic locking (`version`), escalation rules, protected-account and self-change rules, audit in the same transaction.
- **Directory and details:** list filters by status (including "expired" invitations) and role; details page with profile, actions and an Activity tab (`view_activity`).
- **Password reset:** Better Auth reset, restricted to active employees with a password; hashed tokens; password policy enforced server-side; sessions revoked; audited.
- **Mail:** generic SMTP (`server/core/mail/`), loopback-only outside production, Mailpit in `compose.dev.yml`, startup check.
- **Migration 0004** (additive) and runtime grants for `employee_invitation`.
- **Tests written:** `server/modules/employees/tests/{employee-service,invitation,password-reset}.test.ts`, `server/core/mail/tests/mail.test.ts`, additions to `server/core/audit/tests/redact.test.ts` and `server/modules/access/tests/db-hardening.test.ts`, and `test/http/employees.test.ts` (page permissions, invitation endpoints and guards, acceptance, concurrency, resend/cancel/deactivate, password reset, session revocation) with the in-process SMTP sink.
- **Root layout fix:** the font initialization script in `app/layout.tsx` moved from a raw `<script>` in `<head>` to the first child of `<body>` (same code, `id="font-init"`), removing React 19's "Encountered a script tag" console error while still running before first paint. `next/script` `beforeInteractive` was not used because inline scripts with it run only after the Next.js runtime loads, which would bring back the font flash. Theme initialization (next-themes) unchanged.

Migration 0004: applied to `chronexa_test`, and applied to the development database by the user, after a backup and an isolated restore check. The user reported that all checks passed.

### Verification (run manually by the user, results as reported by the user)

- `pnpm lint`: pass.
- `pnpm typecheck`: pass.
- `pnpm test` (unit and integration, including the Employee Management suites): pass.
- `pnpm test:http`: pass.
- `pnpm build`: pass.
- Development database: backup, restore check and migration 0004: pass.
- Manual browser verification: pass.

Exact test counts and command output were not supplied; add them here if needed.

### Status

Employee Management (Phase 1) is complete and verified on `feature/employee-management`. Not committed or pushed; run `/chronexa-review` before committing.

### Deferred (as agreed)

Two-factor authentication, self-service profile editing, live SMTP delivery (Gmail/Zoho configuration needs approval), and confirming the `axllent/mailpit:v1.27` image tag in CI or other environments.

## Client and Company Management (branch `feat/client-management`, 2026-12-15)

Working rule: Claude does not run builds, tests, lint, typecheck, audits, migration generation or database commands. The user runs them and reports results here.

Implemented (details: [PERMISSIONS.md](PERMISSIONS.md), [DATABASE.md](DATABASE.md), [BUSINESS_RULES.md](BUSINESS_RULES.md), [SECURITY.md](SECURITY.md)):

- **Clients module** (`server/core/registry/modules/clients.ts`): optional, enabled by default; actions `view`, `create`, `update`, `manage_contacts`, `activate`, `deactivate`, `archive`, `restore`, `view_activity`; scopes own / assigned (= own until Projects) / all; field groups `internal_notes`, `contact_details`. No seeded role receives anything.
- **Clients** (`server/modules/clients/`): create (with optional primary contact), edit, owner change (All scope only), activate / deactivate / archive / restore, duplicate-name warning within scope, list with search, filters (status, country, marketplace, type) and sorting, detail with Overview, Contacts, Notes and Activity tabs. Codes `CL-00001`… from a sequence.
- **Contacts:** multiple per client, primary-contact rules, successor on deactivation, duplicate email / phone-only rules, parent-row locking.
- **Reference data** (`server/modules/reference-data/`, `/admin/reference-data`): ISO country list (activate / deactivate), marketplaces and contact channels (create, edit, deactivate, archive, restore) on a generic category table; `settings.view` / `settings.manage`.
- **Global audit log:** new registry hook `auditRecordScope`; client entries follow client scope and field masking in the list and CSV.
- **UI:** Operations → Clients in the sidebar; Reference data under Administration; dashboard and admin overview links; shared `ActivityTable` (employee activity now uses it; booleans display as Yes/No).
- **Refactors (approved):** test registry module `clients` → `parents`; shared validation in `lib/validation/common.ts` (employee validation messages unchanged).
- **Runtime privileges** for the new tables and sequence; test reset updated.

Tests written (NOT RUN):

- `server/modules/clients/tests/client-service.test.ts` — create, codes (gaps, CL-99999 → CL-100000, concurrency, immutability), update, owner changes, references, duplicate names in scope.
- `server/modules/clients/tests/contacts.test.ts` — primary rules, duplicates, field and action permissions, scope, archived clients, concurrency (parallel adds, parallel primary changes, deactivate vs. set-primary race, lock wait proven with `waitUntilBlocked`), database rules.
- `server/modules/clients/tests/lifecycle.test.ts` — transitions, archived read-only, restore to inactive, list filters, guards, `assertClientOpenForNewWork`.
- `server/modules/clients/tests/scope.test.ts` — own / assigned / all, not-found everywhere, activity scope, prerequisites, module switch, revoked and narrowed grants.
- `server/modules/clients/tests/fields.test.ts` — masking in detail, list, search and counts; write refusal; create-form contact permission; note text never audited; activity, global audit list and CSV masking and client scope.
- `server/modules/reference-data/tests/{countries,service}.test.ts` — seeded list equals `ISO_COUNTRIES`, activation, records keep inactive items, category integrity (23503 / 23514 / 23502), guards.
- Additions to `server/modules/access/tests/db-hardening.test.ts` (runtime role on the new tables) and `server/core/registry/tests/registry.test.ts`; renamed test module in the authz and module-service tests.
- `test/http/clients.test.ts` — page matrix, 404 for out-of-scope clients, protected values absent from HTML, revocation and module switch on the next request.

### Migration 0005

`db/migrations/0005_shocking_firebrand.sql`, generated by the user with `pnpm db:generate` (a second run reported no schema changes). Claude added by hand: `chronexa_next_client_code()` (after `CREATE SEQUENCE`, before `CREATE TABLE "client"`), sequence ownership, guard / no-truncate / deferred primary-contact triggers, and the 249-row ISO country seed (checked identical to `countries.ts`). `meta/0005_snapshot.json` and `_journal.json` are as generated: the snapshot chains to 0004, adds four tables, two enums and one sequence, and changes no existing table. Migrations 0000–0004 are unchanged.

An early `pnpm db:migrate` on the development database, before the custom SQL existed, failed (most likely `function chronexa_next_client_code() does not exist` at `CREATE TABLE "client"`). Drizzle runs pending migrations in one transaction, so it rolled back; `drizzle.__drizzle_migrations` still had 5 rows (reported by the user). A read-only check that no 0005 objects remain is listed in the verification commands.

Applied to `chronexa_test` and, by the user on 2026-12-16, to the development database (see the verification results below).

### Verification

All checks — `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:http`, `pnpm build`, `pnpm audit`, migration apply, manual browser checks: **NOT RUN — Awaiting manual execution by the user.**

### Deferred (as agreed)

Client welcome email (portal phase), Assigned scope via projects and "no archive with open projects" (Project Management), staff 2FA.

### First verification run (by the user) and corrections

Reported: lint 0 errors / 1 warning; typecheck 3 errors; `pnpm test` 432 passed, 13 failed (445); build and `test:http` blocked by the type errors; `pnpm audit --prod` only the known esbuild advisory.

Fixed:

- **Type errors** (`app/(dashboard)/clients/[clientId]/page.tsx`): the overview props are now built by destructuring internal notes and contacts out of the service result and serialising the dates, with no casts; notes and contacts go only to their own tabs. The unused `TABS` constant now drives the list of available tabs (lint warning).
- **Client search** (`client-service.ts`): the contact-search subquery interpolated a Drizzle alias into a raw `sql` template, which rendered `from "search_contact"` without the real table. It now uses the query builder (`exists(db.select().from(searchContact)…)`). This was the only raw SQL fragment using an alias.
- **Test fixtures:** `auditLog.createdAt` → `auditLog.occurredAt` (lifecycle ordering); one-character contact names (`"X"`, `"A"`…) failed the 2-character name rule before reaching the permission, scope, archive or concurrency checks they test; renamed. The duplicate-scope test created a visible same-name client before testing a rename to the hidden name, so the warning was correct; reordered, and it now also asserts that the warning lists only in-scope clients and never the hidden client's id or code.
- **HTTP test** (not yet run): protected-field checks now request each detail tab.

Verification of this correction pass: **NOT RUN — Awaiting manual execution by the user.**

### Verification results (run manually by the user, 2026-12-16, as reported by the user)

| Check                                               | Result                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `pnpm lint`                                         | Pass: 0 errors, 0 warnings                                                      |
| `pnpm typecheck`                                    | Pass: 0 errors                                                                  |
| `pnpm test` (unit and integration, `chronexa_test`) | 445 / 445 passed; the 13 earlier failures are resolved                          |
| `pnpm test:http` (production build)                 | 153 / 153 passed                                                                |
| Total automated tests                               | 598 / 598 passed                                                                |
| `pnpm build`                                        | Pass                                                                            |
| `pnpm audit --prod`                                 | Only the known moderate esbuild advisory (accepted limitation, see SECURITY.md) |
| Development database                                | Backup, restore verification and migration 0005: done                           |
| Manual browser testing                              | Completed by the user; detailed per-step results not supplied                   |

### Final review (read-only, `/chronexa-review`, 2026-12-16)

Reviewed: client scope on every read, mutation, Server Action and page; field-level masking in detail, list, search, counts, activity, global audit list and CSV; note text kept out of the audit log; database triggers, constraints and runtime grants; contact locking and the primary-contact rules; compatibility with RBAC, Employees and Audit. No critical, high or medium findings. Low findings and decisions (user, 2026-12-16):

1. **Fixed — hidden phone comparison through renames.** Renaming a phone-only contact could fail as a duplicate when another phone-only contact had that name and the same hidden number. `updateContact` now refuses any name change without `clients.fields.contact_details.read` (`FIELD_FORBIDDEN`, same answer for every contact, so it reveals neither matching numbers nor whether a contact has an email). The job title stays editable; the contact form shows the name read-only for these users. Tests: `contacts.test.ts` ("renaming cannot reveal hidden phone numbers").
2. **Fixed — misleading archived message.** `rethrowClientError` now gives the archived-client message only for the two archived guards of migration 0005 (exact messages in `ARCHIVED_GUARD_MESSAGES`, checked against the database by a test). Other 42501 errors (other guards, missing runtime grants) get the generic "This record is protected and cannot be changed that way." with no database details. Tests: `errors.test.ts`.
3. **Confirmed, fix proposed, awaiting approval — direct-SQL concurrency.** Through the services the rule holds (every contact change locks the client row `FOR UPDATE`). With direct SQL, two concurrent transactions on one client can both pass the commit-time check on their own snapshots: one inserts an active non-primary contact while the other deactivates the only (primary) contact; both commit and the client has an active contact and no primary. "At most one primary" and "primary is active" cannot be broken (unique index, row check). Proposed additive migration 0006: `CREATE OR REPLACE` of `chronexa_client_contact_primary_check()` taking a per-client transaction advisory lock before counting. Not written to `db/migrations/` until approved.
4. **Deferred — user deletion against archived clients.** `ON DELETE SET NULL` from `user` would be refused by the archived-client guards. The application never deletes users.
5. **Deferred — cosmetic audit detail.** Reference-data audit entries use the pre-lock `actor.userId` (same id as the re-loaded actor).
6. **Deferred — bulk owner reassignment.** Clients keep a deactivated owner until someone with All scope reassigns them one by one.

Verification of fixes 1 and 2: **NOT RUN — Awaiting manual execution by the user.**

### Status

Client and Company Management is complete and verified on `feat/client-management`, except the review fixes 1 and 2 above (verification pending) and the decision on proposed migration 0006. Not committed, pushed or merged. Project Management not started.

## Project Management (branch `feat/project-management`, 2026-12-16)

Working rule unchanged: Claude does not run builds, tests, lint, typecheck, audits, migrations or database commands. The user generated migrations 0006 and 0007 with `pnpm db:generate` and installed `react-markdown@10.1.0` and `remark-gfm@4.0.1`. Migrations 0006 and 0007 were later applied to the development database by the user (see "First verification run" below).

Decisions D1–D10 approved by the user on 2026-12-16. Details: [PERMISSIONS.md](PERMISSIONS.md), [DATABASE.md](DATABASE.md), [BUSINESS_RULES.md](BUSINESS_RULES.md), [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md).

### Migrations

- **0006 `client_contact_primary_lock`** (closes review finding 3 of the client module): `CREATE OR REPLACE` of `chronexa_client_contact_primary_check()` taking a per-client transaction advisory lock before recounting. Correct under READ COMMITTED (fresh snapshot per statement), SERIALIZABLE (SSI aborts one transaction, 40001), refused under REPEATABLE READ (0A000). Snapshot `0006` equals `0005` apart from ids.
- **0007 `project_management`**: tables `project_status`, `project`, `project_assignment`, `project_link`, `project_pricing`, `project_zoho_application`, `project_status_history`; `chronexa_next_project_code()` created after its sequence and before `CREATE TABLE "project"`; guards for client immutability, archived projects and archived clients (child records included), status rules (one active open default, last active per category, inactive not newly selectable), reopen rules, no deletes except Zoho associations; status seed; Zoho application reference category (empty).
- Migrations 0000–0005 and their snapshots: unchanged (read-only `git diff`). Journal has idx 6 and 7.
- `db/provisioning/runtime-privileges.sql` and `test/db.ts` updated for the new tables and sequence.

### Implemented

- **Projects module** (`server/core/registry/modules/projects.ts`, `server/modules/projects/`): CRUD, lifecycle (status changes, completion date in Asia/Dhaka, archive / restore, reopen), team assignment, Markdown notes, links (http/https only, never fetched, internal / client-visible, removal history), optional pricing (`project_pricing`, exact decimals per currency minor units, field-permission controlled), Zoho applications, status administration (`projects.manage_statuses`), activity, duplication with opt-in copying.
- **Clients integration:** Assigned scope now includes clients of non-archived projects the employee owns or is assigned to, read-only (D2a–D2c), everywhere clients are read; client archive blocked while the client has open projects; client page Projects tab.
- **UI** (`features/projects/`, `app/(dashboard)/projects/`, `/admin/project-statuses`): list and Kanban (dnd-kit with keyboard "Move to"), filters, create / edit form, detail tabs (overview, team, notes, links, pricing, activity), safe Markdown viewer and editor, duplicate dialog; sidebar, dashboard and admin links.
- **Docs:** PERMISSIONS, DATABASE, BUSINESS_RULES, ARCHITECTURE, SECURITY, ROADMAP, PROGRESS.
- **Dependencies:** only `react-markdown@10.1.0` and `remark-gfm@4.0.1` added; the lock file adds 162 packages and changes or removes none. No other dependency changed.

### Tests written (NOT RUN)

- `server/modules/projects/tests/`: `project-service`, `lifecycle`, `statuses`, `database` (direct-SQL rules and deterministic concurrency with `waitUntilBlocked`), `scope`, `pricing-fields`, `links-duplicate`, `currency-time`.
- `server/modules/clients/tests/contact-primary-lock.test.ts` (0006 under each isolation level) and `project-access.test.ts` (client access through projects, read-only, revocation on the next request).
- `features/projects/lib/tests/safe-url.test.ts`.
- Additions to `server/modules/access/tests/db-hardening.test.ts`, `server/core/registry/tests/registry.test.ts`, `server/modules/clients/tests/scope.test.ts`; helpers in `test/locks.ts`.
- `test/http/projects.test.ts`.

### Verification

All checks — `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:http`, `pnpm build`, `pnpm audit --prod`, migration apply, manual browser checks: **NOT RUN — Awaiting manual execution by the user.**

### Deferred (as agreed)

Attachments, project templates, Calendar and Gantt views, hours and progress (D7), Tasks, Milestones, Finance, staff 2FA.

### First verification run (by the user, 2026-12-16, as reported)

| Check                          | Result                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`                    | Pass, no warnings                                                                                                                                                                                                                                                                                                                                             |
| `pnpm typecheck`               | 1 error: `server/modules/projects/validation.ts:172` (TS2345, `.pipe(optionalDateSchema)`)                                                                                                                                                                                                                                                                    |
| `pnpm test`                    | 554 passed, 6 failed (560); 37 files passed, 5 failed. All 5 primary-contact concurrency tests and all 17 project database tests passed                                                                                                                                                                                                                       |
| `pnpm test:http`, `pnpm build` | Blocked by the type error                                                                                                                                                                                                                                                                                                                                     |
| `pnpm audit --prod`            | 2 moderate: known esbuild (GHSA-67mh-4wv8-2f99) and new semver (GHSA-rfgr-cjwv-66j6)                                                                                                                                                                                                                                                                          |
| Manual browser checks          | All seven passed: create / edit / duplicate (including cross-client confirmation); Kanban drag and drop and keyboard "Move to"; complete, cancel, archive, restore, reopen; Markdown notes load no images; pricing hidden without the pricing permission; status admin guards; Assigned-scope employee sees the client read-only and loses it once unassigned |
| Development database           | `pnpm db:migrate` run by the user (unplanned, at the end of the command list). `drizzle.__drizzle_migrations` has 8 rows; rows 7 and 8 match the SHA-256 of the 0006 and 0007 files; the six statuses are seeded with Not Started as the only default. **0006 and 0007 are treated as applied and must not be edited.**                                       |

### Corrections (2026-12-16)

- **Type error (application code).** `completionDateSchema` piped `z.string()` (input `string`) into `optionalDateSchema` (input `string | null | undefined`); Zod 4 types a pipe's second schema input against the first's output, so the input types clashed. It is now `optionalDateSchema.transform(...)` that adds "Enter the completion date." and returns `z.NEVER` for an empty value, so the output type is `string`; the `as string` cast in `setCompletionDate` is removed. Same calendar, range, trimming and empty rules; the future-date check (Asia/Dhaka) stays in the service. Missing or `null` input now gets the "Enter the completion date." message instead of a type error.
- **Registry test.** `sqlText` serialised Drizzle chunks with `JSON.stringify` (circular column ↔ table references). It now compiles the condition with `new PgDialect().sqlToQuery(q).sql`. Assertions unchanged.
- **Field-permission tests (test mistakes; service behaviour correct).** Missing field-group Edit refuses with `FIELD_FORBIDDEN` (the contract of `assertWritableFields`, as in the clients module); missing actions refuse with `FORBIDDEN`. Tests corrected:
  - `clients/tests/project-access.test.ts`: the employee lacked `clients.fields.contact_details.edit`, so `addContact` with an email stopped at the field check. The employee now holds every client action and field permission at Assigned scope (no ownership, no All), so each mutation reaches the read-only rule; covers client update (with internal notes), add / update / set-primary / deactivate contact, activate, deactivate, archive; asserts client and contact rows are unchanged.
  - `projects/tests/lifecycle.test.ts`: split into missing `projects.cancel` (FORBIDDEN, with and without a reason, holding the notes field), reason without notes Edit (FIELD_FORBIDDEN; cancelling without a reason succeeds), and full success (reason stored, never audited, hidden without Read).
  - `projects/tests/links-duplicate.test.ts`: one test per option: hidden source (NOT_FOUND), internal notes and pricing without Edit or with Read only (FIELD_FORBIDDEN), links and assignments without the action (FORBIDDEN), mixed selection, the same limited actor succeeding without the gated options, missing `projects.create` (MISSING_PREREQUISITE), cross-client confirmation for each client-specific option. Every refusal asserts unchanged row counts in all five project tables.
  - `projects/tests/pricing-fields.test.ts`: FIELD_FORBIDDEN for no access and Read-only, for first and existing pricing, rows unchanged; internal notes refused for set, clear and create with no access and with Read only; nothing written, no "Sneaky" project, no note text in the audit.
- **New tests:** `projects/tests/validation.test.ts` (completion-date schemas) and a service-level regression in `lifecycle.test.ts` (empty, null, invalid, non-ISO and future corrections refused with the row unchanged; padded valid date accepted).
- **No schema change** and no new migration needed.

### Second verification run (by the user, 2026-12-16, as reported)

| Check                              | Result                                                                                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git diff check                     | Pass                                                                                                                                                                 |
| `pnpm lint`                        | Pass: 0 errors, 0 warnings                                                                                                                                           |
| `pnpm typecheck`                   | Pass                                                                                                                                                                 |
| `pnpm test` (unit and integration) | 587 / 587 passed                                                                                                                                                     |
| `pnpm test:http`                   | 165 / 165 passed                                                                                                                                                     |
| Total automated tests              | 752 / 752 passed                                                                                                                                                     |
| `pnpm build`                       | Pass                                                                                                                                                                 |
| Manual browser checks              | 7 / 7 passed (both rounds)                                                                                                                                           |
| Standalone output                  | Contains `semver@7.8.6` **and the vulnerable `semver@6.3.1`**; the earlier assumption that it is build-time only was wrong (corrected in [SECURITY.md](SECURITY.md)) |

### semver advisory (GHSA-rfgr-cjwv-66j6)

Not introduced by this branch (already in `main`'s lockfile; newly published), but it ships in the standalone build. Approved by the user on 2026-12-16; added to `overrides` in `pnpm-workspace.yaml` next to the existing `browserslist` entry (no other override, dependency or version changed):

```yaml
semver@6: ^6.3.2
```

`pnpm-lock.yaml` is not yet updated: the user runs `pnpm install`.

### Post-override verification (by the user, 2026-12-16, as reported)

| Check                    | Result                                                       |
| ------------------------ | ------------------------------------------------------------ |
| `pnpm install`           | Pass                                                         |
| `pnpm lint`              | 0 errors, 0 warnings                                         |
| `pnpm typecheck`         | Pass                                                         |
| `pnpm test`              | 587 / 587 passed (43 files)                                  |
| `pnpm test:http`         | 165 / 165 passed (5 files)                                   |
| Total automated tests    | 752 / 752 passed                                             |
| `pnpm build`             | Pass                                                         |
| Standalone output        | `semver` 6.3.2 and 7.8.6; vulnerable 6.3.1 no longer present |
| `pnpm audit --prod`      | Only the known moderate esbuild advisory                     |
| Manual browser checks    | 7 / 7 passed (previous rounds)                               |
| Migrations 0006 and 0007 | Applied and verified on the development database             |

Committed by the user as `32d2233` (`feat(projects): implement project management and security hardening`). Lockfile check (read-only, against `926e78b`): the only removed lines are `semver@6.3.1` entries, replaced by `6.3.2`, plus the new `overrides` entry; every other lockfile change is an addition from `react-markdown` / `remark-gfm`. `package.json` adds only those two packages.

### Final review (read-only, `/chronexa-review`, 2026-12-16)

Reviewed: project scopes and every service entry point (Server Actions are thin adapters over `runAction`); client hiding in project detail, list, board, search, sort and filters; assignment-derived client access, read-only rule and revocation; field groups (internal notes, pricing) in reads, writes, duplication and audit masking; pricing decimals; duplication; Markdown and URL policy; audit and CSV privacy; migrations 0006 and 0007 (guards, lock order, isolation levels, SECURITY DEFINER history); runtime grants and the test reset; dependencies; compatibility with Clients, Employees, RBAC and Audit. **No critical or high findings.** Awaiting the user's decisions; nothing fixed.

- **M1 (Medium) — assignment-derived client access can be made permanent.** `assertClientForNewProject` (`server/modules/projects/project-service.ts`) accepts any client inside the actor's `clients.view` scope, including clients reached only through a project assignment. An assignee who also holds `projects.create` (or `projects.duplicate`) can create a project for that client, becomes its owner, and keeps client access after being unassigned (owners qualify under D2b) until that project is archived, which needs it to be closed. The client page also shows "New project" to them. Proposed fix: creating or duplicating into a client needs the client to be in the actor's Own or All client scope (owner or `clients.view` at All, as `mayManageClient`), not access derived from projects; add tests. Alternative: accept and document as intended.
- **L1 (Low) — link URLs and titles are stored in the audit log.** Add, edit and remove events record `title` and `url`, so a URL that contains a share token stays in project activity, the global audit list and CSV after the link is removed (visible to the same project readers). Option: record only the host, or a marker, in the audit.
- **L2 (Low) — direct-SQL restore can carry other changes.** `chronexa_project_guard` refuses changes while archived, but a single UPDATE that clears `archived_at` and also changes other columns passes. The services never do this. Option: an additive migration that refuses other column changes in the restoring UPDATE.
- **L3 (Low) — project audit payloads include `clientId`.** Project activity readers without client access see the opaque client UUID (never name or code), which lets them tell that two projects share a client. Option: omit `clientId` from project audit payloads, or mask it for readers without client access.
- **L4 (Low, known) — Kanban column caps** of 100 open / 50 closed cards, with no "load more".
- **Info — status configuration in the global audit** (`project_status` entries) has no record scope; any `audit.view` holder sees status label and colour changes. Not sensitive.

### Review corrections (2026-12-16, approved: fix M1, L1, L2, L3; defer L4; status audit visibility accepted)

- **M1 — fixed.** `assertClientForNewProject` (create and duplicate) now locks the client row FOR SHARE inside the transaction and requires `mayManageClient` (owner, or `clients.view` at All; no `clients.update` needed); assignment-derived visibility gets FORBIDDEN. `mayManageClient` moved to `clients/public-api.ts` (with `manageableClientCondition` for SQL). Form options list only such clients; `getClient().allowed.createProject` drives the client page's "New project" button; duplication checks the target client before the cross-client confirmation. Tests: `projects/tests/client-ownership.test.ts` (assigned-only create and duplicate refused with no rows written, forged extras, owner and All allowed without `clients.update`, assignment removal ends access, concurrent owner change and concurrent narrowing of `clients.view` both refused, deterministic with `backendBlockedBy`); HTTP: no button and no option for an assigned-only employee, both present with All.
- **L1 — fixed.** Link add / update / remove audit entries store `linkId`, `visibility` and `titleChanged` / `urlChanged` markers only; duplication records only `linkCount`. Older entries: `title` and `url` are removed on read (registry `auditRedaction.omit`) in project activity, the global audit list and CSV. Stored entries unchanged. Limitation: the old text stays in the database and backups (append-only), visible only with direct database access. Tests: `projects/tests/audit-privacy.test.ts`.
- **L3 — fixed.** New registry hook `auditRedaction.references` (`clientId` → `client`): the audit service (`redactAuditPayloads`) keeps a referenced id only when the reader can see that record through the referenced type's `auditRecordScope`, batched per page; fails closed. Applied to the global audit list, CSV and project activity, including older entries. Tests: unauthorised readers (no `clients.view`, Own of another client, Assigned without relation) and authorised readers (owner, All, assignment-derived).
- **L2 — tests written, migration pending generation.** `projects/tests/restore-guard.test.ts` (plain restore; restore with name, priority, description, internal notes, deadline, completion date, owner or status change; `archived_by` / version rules; archived client; 0007 guard unchanged; restore service unchanged). The SQL for migration 0008 is in the task report and DATABASE.md; it is written into the file after the user generates it.
- **L4 — deferred** (Kanban column caps documented; future "Load more" per column). Status configuration audit visibility: accepted as intended.

Verification of these corrections: **NOT RUN — Awaiting manual execution by the user.**

### Verification of the review corrections (by the user, 2026-12-16, as reported; commit `55959fa` with 0008 still a placeholder)

| Check               | Result                                                |
| ------------------- | ----------------------------------------------------- |
| `pnpm typecheck`    | Pass                                                  |
| `pnpm lint`         | 1 warning: unused `ctx` in `client-ownership.test.ts` |
| `pnpm test`         | 603 passed, 11 failed                                 |
| `pnpm test:http`    | 167 / 167 passed                                      |
| `pnpm build`        | Pass                                                  |
| `pnpm audit --prod` | Only the known moderate esbuild advisory              |

Causes and corrections:

- **Migration 0008 was still the Drizzle placeholder** (the restore-guard tests failed: no trigger, no message in the file). The approved SQL is now in `db/migrations/0008_project_restore_guard.sql`; journal (idx 8) and `meta/0008_snapshot.json` (equal to 0007 apart from ids) are as generated; migrations 0000–0007 unchanged since `32d2233`. `chronexa_test` is recreated and migrated on every run, so the tests pick it up. The development database must not have recorded the placeholder; check before `pnpm db:migrate` (command in the task report).
- **`audit-privacy.test.ts` (test fixture).** The "Assigned Reader" narrowed `projects.view` to Assigned but kept `projects.view_activity` at All; `authorize()` refuses an action granted wider than its prerequisite, so `listProjectActivity` refused. Both are now Assigned. Production authorization and redaction rules unchanged; coverage kept (owner, All, assignment-derived, unauthorised readers).
- **Unhandled rejection in `client-ownership.test.ts` (test helper).** `refused()` received an already-started promise and awaited the row count before attaching a handler, so a fast FORBIDDEN rejected unhandled (and "before" was counted after the attempt began). It now takes a function and starts the operation after counting; every refusal is awaited and asserted.
- **Lint:** unused `ctx` removed from `client-ownership.test.ts`.

Verification of these corrections: **NOT RUN — Awaiting manual execution by the user.**

### Status

Not complete. Review corrections M1, L1, L2 (migration 0008 now written) and L3 await the user's verification run and the application of 0008 to the development database. Not pushed or merged.

## Task & Milestone Management (branch `feat/task-milestone-management`, 2026-12-16)

Working rule unchanged: Claude does not run builds, tests, lint, typecheck, audits, migrations or database commands; the user runs them and commits each approved task.

Plan, decisions D1–D12 and clarifications C1–C7 approved by the user on 2026-12-16: [plans/task-milestone-management.md](plans/task-milestone-management.md). Confirmed rules: [BUSINESS_RULES.md](BUSINESS_RULES.md) ("Tasks and milestones"); planned permissions: [PERMISSIONS.md](PERMISSIONS.md) ("Tasks and milestones (planned)").

### Prerequisite

Migration 0008 (`project_restore_guard`, Project Management review L2) is written but, per the last record above, not yet applied to the development database and not yet verified. Task T2 (migration 0009) starts only after the user confirms both. The user started T2 on 2026-12-16 ("T1 documentation is approved and committed. You may now start T2 only"); 0008 must still be applied and verified before 0009. Update: 0009 is applied; 0008 turned out to be recorded with the placeholder hash, see "Migration 0008 hash mismatch and migration 0010" below.

### Tasks

| Task   | Status                                                                                          |
| ------ | ----------------------------------------------------------------------------------------------- |
| T1     | Done (documentation only), committed                                                            |
| T2     | Done, committed (`f8a55bd`)                                                                     |
| T3     | Committed (`6cebf34`)                                                                           |
| T4–T7  | Committed (`e9d6673`, corrections `e847bd5`)                                                    |
| T8–T14 | Committed and merged into `main` through PR #7; final automated tests passed (user, 2026-12-18) |
| T15    | Documentation and review done; merged through PR #7                                             |

### T1 — decisions and plan (documentation only)

- Added `docs/plans/task-milestone-management.md` (decisions, clarifications, schema outline, tasks, verification commands).
- `BUSINESS_RULES.md`: "Tasks and milestones" rules (ownership vs assignment, team removal, project cancellation cascade, progress display, company-timezone dates, deferred notifications).
- `PERMISSIONS.md`: planned `tasks` catalogue and scopes (not yet registered).
- `ROADMAP.md`: Day 5–6 part 2 status note.
- Corrections after the user's review (2026-12-16): project cancellation needs an explicit confirmation of the open task and milestone counts (declining changes nothing; C5); one eligibility rule for task owners and assignees covering team removal, employee deactivation (T7 now also changes `employees/employee-service.ts`), project owner change and reopening, enforced by deferred database checks at commit (C3). Second correction (same day): no "Needs owner" fallback; every project has an active owner, deactivating a project owner needs an active replacement (projects and open tasks transferred, task assignments ended, in one transaction), older projects with an inactive owner show an administrator warning and block task creation and reopening; project completion is refused while open or on-hold tasks or open milestones remain. Third clarification (same day; one replacement for all projects, `projects.update` + `projects.view` at All with Projects enabled, archived projects not blocking were approved): deactivation never modifies archived projects (owners, task owners, assignment history kept); the commit-time check covers open tasks of non-archived projects; deactivation vs project-owner change concurrency tests added to the T2 and T7 plans.

No code, schema, migration or test changes. Verification: not applicable (documentation only).

### T2 — schema, migration 0009, database guards and tests

- `server/modules/tasks/schema.ts`: `task_status`, `milestone`, `task`, `task_assignment`, `task_dependency`, `task_status_change`, enum `milestone_status`, sequence `task_code_seq`.
- `server/modules/tasks/constants.ts`: limits (depth 10, 50 predecessors), `DEFAULT_TASK_STATUSES`, `TASK_DB_MESSAGES` (the exact trigger messages).
- `db/migrations/0009_task_milestone_management.sql`: generated by `pnpm db:generate --name task_milestone_management` (run once by Claude, with the user's approval), then extended by hand with the code function, guards, deferred ownership and status-set checks, project and employee owner guards, truncate blockers and the status seed. The snapshot and journal entries are generated. Migrations 0000–0008 are unchanged. Applied to the development database (user, 2026-12-16, as reported). Details: [DATABASE.md](DATABASE.md) ("Task and milestone management (migration 0009)").
- `drizzle.config.ts`, `db/index.ts`: tasks schema registered.
- `db/provisioning/runtime-privileges.sql`: 0009 grants.
- `test/db.ts`: truncates the task tables and re-seeds the task statuses.
- Tests written (**NOT RUN**):
  - `server/modules/tasks/tests/helpers.ts`;
  - `database.test.ts`: identity, cross-project keys, tree, dependencies, completion, statuses, milestones, closed/archived parents, project completion/cancellation, history, status administration, REPEATABLE READ, migration text;
  - `ownership-db.test.ts`: eligibility, team removal, project owner change, project owner active, deactivation with replacement, archived projects untouched, closed-project removal exception, inactive-owner path;
  - `concurrency.test.ts`: every race in the plan;
  - `server/modules/access/tests/db-hardening.test.ts`: "task tables (migration 0009)".
- Deviation from the plan: the commit-time ownership check uses one global advisory lock instead of one per project, to avoid lock-order deadlocks between committing transactions; see DATABASE.md.
- Interpretations to confirm in review:
  - a new task starts open or on hold, and a new milestone starts open;
  - nothing is added, moved or reopened under a closed parent;
  - tasks link only to an open milestone, and an existing link is kept when the milestone closes;
  - the limit of 50 counts predecessors per task.
- Known effect until T7: the Employees deactivation refuses project owners with the database error "Transfer this employee's projects to an active owner first".

Verification: **NOT RUN — Awaiting manual execution by the user.**

### Migration 0008 hash mismatch and migration 0010 (2026-12-16)

Reported by the user: migration 0009 is applied to the development database. Migration 0008 had been recorded there with a hash that does not match the final file: it was applied while the file was still the empty Drizzle placeholder (see "Verification of the review corrections" above). The database confirms that `chronexa_project_restore_guard()` and the `project_restore_guard` trigger are missing, so review fix L2 was not in force there. `chronexa_test` was not affected, because it is migrated from scratch on every run.

The fix is not to edit 0008 or its recorded row. The user generated a new custom migration, `0010_project_restore_guard.sql`, and Claude wrote it:

- it uses `CREATE OR REPLACE FUNCTION` with the 0008 body, then `DROP TRIGGER IF EXISTS` and `CREATE TRIGGER`;
- it is idempotent, so it is correct both where 0008 created the objects and where it did not;
- it changes no data and no privileges.

Migrations 0000–0009 and their journal entries are unchanged. Details and a check query: [DATABASE.md](DATABASE.md) ("Project restore guard, re-applied (migration 0010)").

Files:

- `db/migrations/0010_project_restore_guard.sql`: the custom SQL;
- `meta/0010_snapshot.json` and the journal entry (idx 10): as generated;
- `server/modules/projects/tests/restore-guard.test.ts`: tests for the 0010 text, the trigger present once after all migrations, 0010 recreating the guard where it is missing (in a rolled-back transaction), and 0010 running cleanly twice. The existing cases are kept: a plain restore succeeds, and a restore combined with other changes is refused;
- `docs/DATABASE.md`: the hash mismatch, the 0010 section and the check query; 0009 marked applied;
- `docs/SECURITY.md`: the restore guard was missing on the development database until 0010.

Verification: **NOT RUN — Awaiting manual execution by the user.** 0010 is not applied.

### T3 — registry module, scope SQL, audit scope and redaction, repository locking helpers (2026-12-16)

Scope confirmed with the user: the plan's T3 only. Task and milestone services are T4–T9.

- `server/core/registry/modules/tasks.ts`: the `tasks` module ("Tasks & milestones").
  - Optional, enabled by default, depends on `projects`.
  - Actions as in PERMISSIONS.md: `view` and `view_activity` scoped Own / Assigned / All; `cancel` requires `change_status`; the others require `view`. No field groups.
  - Entity types: `task`, `milestone`, `task_status`.
  - `auditRecordScope` for `task` (the task scope) and `milestone` (any `tasks.view` scope, project visible).
  - `auditRedaction` for both: `description` omitted; `projectId` and `clientId` kept only for readers who can see that project or client.
- `server/core/registry/index.ts`: registered after Projects.
- `server/modules/tasks/scope-sql.ts`:
  - `ownTasks`;
  - `assignedTasks`: a current task assignment, or a project the employee owns or is on the team of;
  - `visibleProjectOf`, `tasksInVisibleProjects` and `milestonesInVisibleProjects`, which apply the `projects.view` scope through `projectScopeCondition`, without evaluating the Projects scope builders.
- `server/modules/tasks/repository.ts`:
  - column sets;
  - lookups: `findTaskInScope`, `findMilestoneInScope`, `visibleMilestoneCondition`, `findVisibleProject`;
  - the lock-order helpers `lockClientShared`, `lockProjectForTasks`, `lockProjectForTaskChange`, `lockTaskForChange` and `lockMilestoneForChange`. They authorise the given keys and `tasks.view`, and lock the client and project FOR SHARE, then the record FOR UPDATE. They refuse archived clients and projects, and completed or cancelled projects unless allowed, and check the version;
  - `lockRelatedTasksShared` (id order), `findTaskStatus`, `defaultTaskStatus`, `lockMilestoneShared` and `lockEmployeesShared` (id order);
  - messages.
- Core additions, needed for C2 and outside the plan's T3 file list; additive, and no existing module is affected:
  - `ScopeBuilders.base` (`server/core/registry/types.ts`), ANDed by `scopeWhere()` (`server/core/authz/scope.ts`) at every scope, All included;
  - `scopeSubject()` exported from the same file;
  - `AuditRecordScope.recordIds(cond, subject)`, with the audit service (`server/modules/audit/service.ts`) passing the viewer.
- Docs: PERMISSIONS.md (section registered, engine `base`, audit record scope), ARCHITECTURE.md, and a plan status note.
- Tests written (**NOT RUN**):
  - `server/core/registry/tests/registry.test.ts`: module list; the Tasks definition; disabling Projects or Clients disables Tasks; own, assigned and base SQL; milestone audit ids;
  - `server/modules/tasks/tests/scope.test.ts`: Own, Assigned and All; the project-scope intersection, including All with `projects.view` Own or Assigned; no `projects.view`; Super Admin; `view_activity`; revocation by team removal; Tasks or Projects disabled; inactive employee; repository lookups and locks (not found, version, forbidden key, closed project); milestone visibility; task and milestone entries in the global audit log, and payload redaction.
- Visible effect before T4: Tasks appears in Administration → Modules and its permissions in the role editor. There are no task pages or actions yet.

Verification: **NOT RUN — Awaiting manual execution by the user.**

### T4–T7 — statuses, milestones, tasks, assignees and ownership (2026-12-16)

Implemented in one session at the user's request ("complete all four tasks in one continuous implementation session"); T8 onwards not started. T3 was reviewed first (it was not verified): no blocking problem found; `repository.ts` gained additive helpers only (`rethrowTaskError`, `leafCounts`, `lockEligibility`, `lockCurrentTeam`, `projectDeadline`; `lockMilestoneShared` also returns the due date). No migration was added; 0000–0010 are unchanged. No dependency was added.

- **T4 — task status administration:** `status-service.ts` (list, create, edit, activate/deactivate, default, reorder; each mutation under the `chronexa:task-statuses` advisory lock, audited as `task_status.*`), `errors.ts` (translation of the migration 0009 messages and unique constraints; kept separate from the Projects map, which is tied to migration 0007), `validation.ts`, `actions.ts`, `features/tasks/components/task-status-admin.tsx`, `app/(dashboard)/admin/task-statuses/page.tsx` (`tasks.manage_statuses`), Administration navigation entry "Task statuses".
- **T5 — milestones:** `milestone-service.ts` (list with C4 progress over leaf tasks inside the viewer's task scope, create, edit, complete / cancel / reopen with an explicit confirmation of the open-task count, reorder), `progress.ts` (pure progress rules), `features/tasks/components/milestone-list.tsx`, a Milestones tab on the project page (shown with `tasks.view`). Completed, cancelled and archived projects are read-only.
- **T6 — tasks:** `task-service.ts` (`createTask`, `updateTask`, `getTask`, `listTasks`): default status, nesting under C1 (same project, open parent, no cycles, at most 10 levels), owner rules (owner other than oneself needs `tasks.view` at All; eligible owner; open task), milestone must be open, start/due date order, due-date warnings (after the milestone or project deadline), client privacy (client named only with `clients.view` on it), search, filters, sorting and pagination (`TASK_PAGE_SIZE` 25), audit without descriptions. No `/tasks` page yet (T11).
- **T7 — assignees and ownership (C3):** `assignment-service.ts` (assign, unassign, assignee picker; "also add to the team" needs `projects.manage_assignments`), `ownership.ts` and `public-api.ts` (consequences used by Projects and Employees). Projects: team removal passes the member's open tasks to the project owner and ends their task assignments (not for the project owner); an owner change passes the previous owner's open tasks to the new owner and ends their assignments unless they are still on the team; the project page and list show an inactive-owner warning to `projects.view` All viewers. Employees: `deactivateEmployee` takes `replacementOwnerUserId` (required when the employee owns non-archived projects; choosing it needs `projects.update` and `projects.view` at All), transfers projects and open tasks, ends assignments in non-archived projects, never touches archived projects, in one transaction following the plan's lock order; `deactivationPreview` feeds the confirmation dialog (counts only for permitted viewers). Every consequence is audited with its reason (`team_removal`, `project_owner_changed`, `employee_deactivated`).
- Decision to confirm (not in the plan): new assignees are refused on completed and cancelled tasks ("Reopen the task first"); removing an assignee stays allowed on any task of a writable project.
- Known limitations: an employee who owns a non-archived project of an archived client cannot be deactivated (the database refuses the project owner change on an archived client; the message is translated); the inactive-owner count on the dashboard is T12; the open-task count shown in a milestone confirmation can change before submission, in which case the server asks again.
- The T2 note "Known effect until T7" no longer applies: the Employees deactivation now asks for a replacement project owner.
- Tests written: `tasks/tests/statuses.test.ts`, `milestones.test.ts`, `validation.test.ts`, `task-service.test.ts`, `assignments.test.ts`, `ownership.test.ts`; `employees/tests/employee-service.test.ts` updated for the new deactivation result (`projectsTransferred`).

#### Verification run by the user (2026-12-17), before the corrections below

| Check                                          | Result                           |
| ---------------------------------------------- | -------------------------------- |
| Lint                                           | Passed                           |
| T2 tests                                       | 55 passed                        |
| T3 tests                                       | 60 passed                        |
| T4 tests (`statuses.test.ts`)                  | 14 passed, 2 failed              |
| T5 tests (`milestones.test.ts`)                | 14 passed, 1 failed              |
| T6 tests                                       | 27 passed                        |
| T7 tests                                       | 22 passed                        |
| Existing Employees, Projects and Clients tests | 288 passed                       |
| Full suite                                     | 773 passed, 3 failed             |
| Typecheck                                      | Failed, 3 errors                 |
| Build                                          | Failed (follows the type errors) |
| HTTP tests                                     | Not completed                    |

#### Corrections (2026-12-17), NOT RUN

- Typecheck, `features/tasks/components/task-status-admin.tsx`: the row interface had been mis-named `TaskTaskStatusAdminRowData` while the edit state used `TaskStatusAdminRowData` (undeclared), which also broke the `STATUS_CATEGORY_LABELS[editing.row.category]` lookup. The row type is now `TaskStatusAdminRowData = TaskStatusAdminRow`, a type-only import of the service result. Task and project status categories are the same enum type, so the labels map applies unchanged.
- Typecheck, `server/modules/tasks/actions.ts`: `getTaskAction` passed `unknown` to `getTask(…, taskId: string)`; it now validates the id with `parseInput(taskIdSchema, …)` (a VALIDATION result for bad input), no cast.
- Module switch tests: the services were correct (writes re-read the actor and module settings under lock; reads authorise the actor of the request, which production loads per request). The failing assertions called read services with actors loaded before the switch. The tests now reload the actor for reads (as `clients/tests/scope.test.ts` does), keep the stale-actor checks for writes and add more of them (an employee status admin; a milestone edit), and check Super Admin reads and that nothing was written.
- Status usage count, `server/modules/tasks/status-service.ts`: the correlated subquery in the select list of a single-table Drizzle query lost its table qualifiers (`"status_id" = "id"` inside the subquery, comparing the task with itself), so every count was 0. Counts now come from a separate grouped query over all tasks, inactive statuses included. Business rule unchanged.
- `taskStatusOptions()` (no actor) is no longer exported; only `listTaskStatuses` (authorised) uses it.
- Pre-existing in Projects: `server/modules/projects/status-service.ts` built `projectCount` with the same subquery pattern; fixed separately at the user's request, see "Project status usage count fix" below.

Verification after the corrections: **NOT RUN — Awaiting manual execution by the user.**

### Project status usage count fix (2026-12-17, requested by the user; not part of T4–T7)

- Problem: Administration → Project statuses showed 0 projects for every status. `listStatusesForAdmin` selected `(select count(*) from project where project.status_id = project_status.id)` as a field of a single-table query; Drizzle 0.45 (`pg-core/dialect.js`, `buildSelection` with `isSingleTable`) strips table qualifiers from columns inside SQL select fields, so PostgreSQL received `where "status_id" = "id"`, resolved both to `project`, and never matched. Confirmed by reading the Drizzle source; existing tests did not assert the count.
- Fix: `server/modules/projects/status-service.ts` counts with a separate grouped query over `project` (every project using the status, archived included, active or inactive status — the same meaning as before) and maps the counts onto the status rows. No other behaviour, permission or rule changed; the count is display-only (`features/projects/components/status-admin.tsx`).
- Regression test: `server/modules/projects/tests/statuses.test.ts`, "the administration list counts every project per status, active and inactive" (inactive status keeps its count, default status count, unused status 0, every row equal to a SQL ground truth, count kept after reactivation).
- No other select-list correlated subqueries remain under `server/`.

Verification: **NOT RUN — Awaiting manual execution by the user.**

### T8–T15 — lifecycle, dependencies, activity, UI, reports, comments, bulk, docs (2026-12-17)

Written in one batch at the user's request. Answers given at the start: keep manual-only verification; Claude ran `pnpm db:generate --name task_comments` once (migration 0011); comment edit window 15 minutes; comment removal by the author, or by `tasks.update` with `tasks.view` at All; bulk limit 100 tasks; completed and cancelled tasks keep refusing new assignees, in bulk too. Not committed.

- **T8 lifecycle:** `tasks/lifecycle-service.ts` (`changeTaskStatus`, `applyTaskStatusChange`, `taskStatusHistory`, `projectOpenWork`, `assertProjectCompletable`, `cancelProjectOpenWork`): completion blocked by open subtasks (any depth) and open predecessors; cancelling with open subtasks needs an explicit choice (keep or cancel) and, for cancel, the confirmed count; reopening needs an open parent, transfers an ineligible owner to the project owner and ends ineligible assignments; version checks and audit; history with due-date snapshots (database trigger). Projects: `changeProjectStatus` refuses completion with open work and runs the confirmed cancellation cascade in its transaction (`confirmedOpenTasks`, `confirmedOpenMilestones`); confirmation dialogs in `project-lifecycle.tsx` and the project Kanban.
- **T9 dependencies:** `dependency-service.ts` (add, remove, blocked-by and blocking, picker). Both tasks are locked `FOR SHARE` in id order (opposite concurrent additions cannot deadlock); hidden dependencies are flagged without names or counts.
- **T10 activity:** `activity-service.ts` (task and milestone Activity), `task-activity.tsx`, `milestone-activity.tsx`; registry redaction extended (`parentTaskId`, `predecessorTaskId`, `successorTaskId` → task; `milestoneId` → milestone; `body` omitted); audit action labels.
- **T11 UI:** `/tasks` (My tasks by default, everything in scope on request; search, filters, sorting, pagination, overdue and due-soon badges, bulk selection), board (dnd-kit plus a keyboard "Move to" menu, same status service), `/tasks/[taskId]` (overview, assignees, subtasks, dependencies, comments, status history, activity), task form dialog, project Tasks tab (tree and list, progress, creation), sidebar link, loading and error states. New services: `options-service.ts`, `getTaskBoard`, `projectTasks`, the `mine` list filter.
- **T12 reports:** `report-service.ts` (`projectTaskOverview`, `myTaskSummary`, `taskWorkload`), dashboard widget, project overview card. Company date (Asia/Dhaka), leaf-only progress, cancelled excluded, closed and archived projects excluded from overdue, every count scoped.
- **T13 comments:** migration 0011 (`task_comment`, guard and no-truncate triggers), runtime privileges, test reset, `tasks.comment` permission, `comment-service.ts`, `task-comments.tsx`.
- **T14 bulk:** `bulk-service.ts` (status, priority, assignee, milestone; ≤100 tasks; all or nothing; per-task checks; locks in id order), bulk bar in `tasks-table.tsx`.
- **T15:** PERMISSIONS, DATABASE (0011 and lock orders), SECURITY (task data), ARCHITECTURE, BUSINESS_RULES (comments and bulk rules), the plan (T13, T14 rows and notes). Review by inspection (`/chronexa-review` checklist): one issue found and fixed before tests (dependency locks could deadlock on opposite additions). `git diff --check`: clean.
- **Existing tests changed (with reason):** `server/core/registry/tests/registry.test.ts` asserted that `tasks.comment` did not exist (comments were deferred); it now asserts the approved `comment` action and the extended redaction.
- **Tests written:** `tasks/tests/lifecycle.test.ts`, `project-lifecycle.test.ts`, `dependencies.test.ts`, `audit-privacy.test.ts`, `reports.test.ts`, `comments.test.ts`, `bulk.test.ts`, `features/tasks/lib/task-tree.test.ts`, `test/http/tasks.test.ts`.
- **Known limitations:** board columns show at most 100 open / 30 closed cards; the project Tasks tab lists at most 1,000 tasks; bulk changes use no version check (each task is re-validated under lock); bulk assignment never adds to the team; the milestone Activity is a dialog; removed comment text remains in the database (never returned).

Migration 0011: **not applied** (development database application not confirmed).

### T8–T15 — verification results and corrections (2026-12-18)

**First verification (user, before these corrections):**

| Check                                    | Result                                        |
| ---------------------------------------- | --------------------------------------------- |
| Focused Tasks, registry and UI tests     | 258 passed, 11 failed                         |
| Full unit and integration suite          | 840 passed, 11 failed (851)                   |
| HTTP tests                               | 172 passed, 6 failed (178)                    |
| Production build (TypeScript included)   | Passed                                        |
| `pnpm audit --prod`                      | Only the documented moderate esbuild advisory |
| Standalone `pnpm lint`, `pnpm typecheck` | Results not supplied: not verified            |

**Failures and fixes:**

1. `comments.test.ts` (7) and `audit-privacy.test.ts` "markers only" (1): **test mistake.** The tests' project owner held `TASKS_ALL`, which does not include `tasks.comment`, so `addComment` was correctly refused. The tests grant `tasks.comment` explicitly; production authorization unchanged.
2. `audit-privacy.test.ts` global log and CSV (2): **test mistake.** The auditors lacked `audit.export`, which `exportAuditCsv` needs. Granted to those auditors only; every scope assertion kept.
3. `lifecycle.test.ts` nested count (1): **application bug.** Completion counted direct subtasks only. Now every open or on-hold descendant blocks (a cancelled subtask can keep open subtasks); refusals report the visible count plus `hiddenOpenSubtasks`; cascading cancellation over hidden subtasks is refused. Tests added.
4. `security.test.ts` removed demo routes (1): **outdated test.** `/tasks` removed from that list only.
5. `test/http/tasks.test.ts` (5): **application bug.** `app/(dashboard)/tasks/loading.tsx` streamed a 200 response before the pages' permission, module and not-found checks. Removed; the layout now checks `tasks.view` first. Tests added (no task data in refused or 404 HTML and RSC payloads; disabling Projects disables Tasks).

**Hardening:** bulk operations now send `tasks: [{ taskId, expectedVersion }]` and refuse the whole request when any task's version changed (checked under lock, before any write). Tests added (stale and mixed selections, no partial writes, a concurrent edit while waiting for the lock, overlapping requests, success with fresh versions).

**Approved decisions (2026-12-18):** recorded in BUSINESS_RULES.md (workload hidden at Own; My tasks = owned or assigned; comments on closed tasks of open or on-hold projects; internal only; 15-minute window; soft removal; 100-task bulk limit; no automatic team membership; milestone activity in a dialog; integration tests in Tasks; no new assignees on closed tasks; display limits deferred, with limited results stated in the UI).

**Open items:** project completion and cancellation confirmations show project-wide open counts, hidden tasks included (decision needed); the 0009 completion guard checks direct subtasks only (service checks every depth; a guard change needs a new migration, not approved).

**Verification after the corrections: NOT RUN — Awaiting manual execution by the user.** T8–T15 implemented, verification incomplete; not complete, not production-ready.

### T8–T15 — second verification and final corrections (2026-12-18)

**Second verification (user):** stopped at ESLint with one error: `react-hooks/set-state-in-effect`, `features/tasks/components/task-form.tsx:101` (`setDraft(draftOf(task, defaults))`). Typecheck and tests were not reached. **All earlier test fixes remain unverified.**

**Corrections (NOT RUN):**

1. **ESLint (application code):** `TaskFormDialog` now mounts `TaskFormBody` only while open, keyed by project, task id and version; state starts from the task (or fresh defaults); closing discards unsaved changes; the options request sets state only from its response, ignores a superseded session and has "Try again". No rule disabled. No other Tasks or Projects component uses `useEffect`.
2. **Hidden subtasks (approved):** recorded in BUSINESS_RULES, PERMISSIONS and the plan (implemented in the first correction round).
3. **Project completion and cancellation privacy (approved):** new `server/core/confirmation-token.ts`; `assertProjectCompletable` and `cancelProjectOpenWork` take the viewer and disclose counts only to actors who see all unfinished work; generic messages otherwise; `cancellationConfirmation` token in `changeProjectStatus`; project audit `cancelledOpenWork: true` instead of counts; shared UI helper `features/projects/lib/cancel-confirmation.ts` used by the project page and the Kanban board.
4. **Migration 0012 (approved, not generated):** design in DATABASE.md; regression tests in `server/modules/tasks/tests/completion-guard.test.ts` (fail until 0012 is generated, written and applied). Command for the user: `pnpm db:generate --custom --name task_completion_descendants`.
5. **Bulk lock order:** concrete deadlock risks found and fixed (per-project bulk advisory lock; related rows before selected rows; recheck under lock); tests added. Not proven deadlock-free for every combination; remaining cycles are rolled back whole and reported as a retryable conflict.

**Tests added or changed:** `server/core/tests/confirmation-token.test.ts`; `features/projects/lib/tests/cancel-confirmation.test.ts`; `server/modules/tasks/tests/project-lifecycle.test.ts` (privacy: no task permissions, narrow scope, Super Admin, Tasks disabled, hidden counts, stale, tampered and borrowed tokens, revocation, atomicity; audit marker); `completion-guard.test.ts`; `bulk.test.ts` (lock order).

**Status:** implementation complete, verification incomplete; migration 0011 application not confirmed; 0012 not generated. **NOT RUN — Awaiting manual execution by the user.**

### T8–T15 — migration 0012 and final database hardening (2026-12-18)

The user generated `db/migrations/0012_task_completion_descendants.sql` (custom, journal idx 12). No database inspection results were provided with the request.

1. **Migration 0012 written (not applied):** `chronexa_task_open_descendants_guard()` and trigger `task_guard_open_descendants` (fires after `task_guard`): completion refused while any descendant at any depth is open or on hold, including below cancelled subtasks; completion refused outside READ COMMITTED (stricter: SERIALIZABLE now refused too, see DATABASE.md). No new locks, no data or privilege changes, 0000–0011 untouched. Messages in `TASK_COMPLETION_DB_MESSAGES`.
2. **`completion-guard.test.ts` completed:** direct SQL at every depth, max depth, closed trees, READ COMMITTED races against completion (insert, reopen, move; parent level both orders; below a cancelled subtask), REPEATABLE READ / SERIALIZABLE refusals, historical inconsistent rows and the read-only check query.
3. **Bulk lock order:** single reopenings lock the parent before the task (`lockTaskForChange` `sharedFirst`); bulk locks selected parents of selected closed tasks in its first pass. Tests: bulk vs single reopening of a selected child (waits at the parent, stale refusal, nothing written); real services run together (no deadlock conflict); the remaining move cycle forced as a real deadlock (retryable conflict, rows and audit unchanged, retry succeeds). **Not deadlock-free:** a bulk change and a single move of a selected task under another selected task can still deadlock; rolled back whole.
4. **Token review:** no change needed in the token; tests get a synthetic secret from `test/setup.ts` when none is configured (SECURITY.md).

**Status:** implementation complete, verification incomplete; 0011 and 0012 not applied. **NOT RUN — Awaiting manual execution by the user.**

### T8–T15 — third verification and final test corrections (2026-12-18)

**Verification by the user (after the 0012 round):** `git diff --check` passed; ESLint passed; TypeScript passed; focused tests 588 passed, 1 failed, 1 unhandled rejection; full suite 911 passed, 1 failed (912); build and HTTP tests not reached. Every earlier failing test now passes.

**Corrections (NOT RUN — Awaiting manual execution by the user):**

1. **`completion-guard.test.ts` › existing inconsistent records** failed with "cannot ALTER TABLE "task" because it has pending trigger events": completing the task queued 0009's deferred constraint checks (`task_ownership_check`, DEFERRABLE INITIALLY DEFERRED), and PostgreSQL refuses ALTER TABLE on a table with pending events. The fixture now runs those checks at once (`SET CONSTRAINTS ALL IMMEDIATE`; same checks, earlier, none skipped) before enabling the guard again. The test also checks that the guard is enabled inside the transaction and after cleanup, that the inspection query finds the record and leaves every task row (including `xmin`) unchanged, that no inconsistent row remains, and rolls back in `finally` (a connection that cannot roll back is destroyed). Migration 0012 unchanged.
2. **Unhandled rejection in `bulk.test.ts`:** "one stale task refuses every operation" created all four bulk promises at once and attached each refusal handler only when the loop reached it; the milestone change rejected while the loop still awaited the first. Now deferred calls run one after another, each handled as it starts. Also: the parent/child bulk race reads both selections before starting the two requests (they previously started one `await` apart), and the forced-deadlock test handles the other connection's query at once and rethrows an unexpected failure.
3. **Known limitation kept:** bulk change vs a single move of one selected task under another can deadlock; rolled back whole, retryable conflict, retry succeeds (tested). Not deadlock-free.

**Status:** implementation complete, verification incomplete; build and HTTP tests not yet run; 0011 and 0012 application not confirmed. **NOT RUN — Awaiting manual execution by the user.**

### T8–T15 — task detail HTTP 500 (2026-12-18)

**HTTP tests by the user:** 179 tests, 175 passed, 4 failed (security 86/86, tasks 9/13, employees 39/39, authentication hardening 14/14, projects 14/14, clients 13/13). The route authorization and streaming corrections pass. The four failures (`test/http/tasks.test.ts` lines 185, 232, 244, 298) were all an authorised `GET /tasks/[taskId]` answering 500.

**Root cause (one, shared by all four):** the Server Component `app/(dashboard)/tasks/[taskId]/page.tsx` called `taskReadOnlyReason`, a plain function exported from the `"use client"` module `features/tasks/components/task-detail.tsx`. In a production build a Server Component receives only client references for such a module's exports; calling one throws during render, so every authorised render failed (refusals and 404s are decided before it, so they passed). Typecheck and unit tests cannot see this. The server output of the HTTP test server is kept in memory only, so the exact exception text was not available; it was found by source inspection and is the only such import in `app/`.

**Correction (NOT RUN — Awaiting manual execution by the user):** the function moved, unchanged, to the plain module `features/tasks/lib/read-only.ts`, used by the page. No permission, scope, status code or data loading changed. Regression tests: `test/server-client-boundary.test.ts` (no Server Component under `app/` uses a non-component export of a `"use client"` module), `features/tasks/lib/read-only.test.ts`, and in `test/http/tasks.test.ts` every detail tab answering 200 for Super Admin and for a narrow viewer with only `tasks.view` at Own (no optional task permission; hidden client and hidden task text absent; other tasks 404). The four failing tests are unchanged.

**Status:** implementation complete, verification incomplete; 0011 and 0012 application not confirmed. **NOT RUN — Awaiting manual execution by the user.**

### Final status (reported by the user, 2026-12-18)

- The final automated tests passed after the task detail HTTP 500 correction (exact counts not supplied). The branch was committed, pushed and merged into `main` through PR #7.
- Development database (user inspection): 11 migration history entries; 0000–0010 applied; **0011 and 0012 not applied**; `task_comment` absent; triggers `task_guard_open_descendants` and `task_comment_guard` absent. The user applies them after historical data inspection, backup and restore verification. Not marked applied until the user confirms.
- Kept as documented: the 0008 hash discrepancy and its corrective migration 0010; the bulk-change vs single-move deadlock limitation (rolled back whole, retryable).
- The Tasks module is not reopened.

## Timesheets & Time Tracking (branch `feat/timesheet-time-tracking`, 2026-12-18)

Working rule unchanged: Claude does not run builds, tests, lint, typecheck, audits, migrations or database commands; the user runs them. Plan and decisions D1–D16 approved by the user on 2026-12-18 with corrections: [plans/timesheets.md](plans/timesheets.md). Rules: BUSINESS_RULES.md "Timesheets" (closes open decision #7); permissions: PERMISSIONS.md "Timesheets"; database: DATABASE.md "Timesheets (migration 0013)"; security: SECURITY.md "Time data".

### Batch 1 — TS1–TS5 (written, NOT RUN)

| Task    | Status                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TS1     | Documentation written                                                                                                                                              |
| TS2     | Schema and constants written; migration 0013 generated by the user, guard SQL appended (draft deleted), **not applied**; runtime privileges and test reset updated |
| TS3     | Registry module, scope SQL, repository and lock helpers, error mapping, audit scope and redaction, `lib/duration.ts`, `lib/company-time.ts` additions              |
| TS4     | Entry services (create, update, void, move, get, list, warnings), form options, Server Actions                                                                     |
| TS5     | Planned hours and billing default, roll-ups, reports (my day/week, employee, team, project, task, dashboard), activity, Finance read interface, public API         |
| TS6–TS8 | Written in Batch 2 (2026-12-18); see "Batch 2" below; **NOT RUN**                                                                                                  |

- **Tests written:** `server/modules/timesheets/tests/` — `duration`, `company-time`, `session-math`, `rollup` (pure); `database` (constraints, generated columns, guards, eligibility, sessions, isolation, migration text, timezone function); `entries`, `billing`, `scope`, `lifecycle`, `budgets`, `reports`, `audit-privacy`, `concurrency`; plus `server/core/registry/tests/registry.test.ts` (module list and definition) and `server/modules/access/tests/db-hardening.test.ts` (runtime role, time tables).
- **Existing tests changed (with reason):** `registry.test.ts` asserted the exact module list, which now ends with `timesheets`.
- **Migration 0013:** generated by the user (`pnpm db:generate --name timesheets`); generated part checked (enum `time_entry_mode`, four tables, keys, indexes, checks only); custom guard SQL appended by Claude below the generated statements and the draft deleted (2026-12-18). **Not applied.** Every database-backed timesheet test fails until it is applied to the test database. Must not be applied before 0011 and 0012 are verified.
- **Audit fixes (2026-12-18):** employee, team and dashboard summaries (and the Finance interface's new `complete` flag) are marked complete only when the viewer's projects.view hides no project; the service now allows the same five minutes of clock difference for a session's end as the 0013 guard; two duplicate helpers removed from `repository.ts`. Tests added in `reports.test.ts`, adjusted in `session-math.test.ts`.
- **Known limitations:** see DATABASE.md "Timesheets lock order" (two deadlock patterns, rolled back whole and retryable); the form options listed at most 500 projects and 1,000 tasks (replaced by paginated pickers in Batch 2); reports cover at most 366 days per request; the Finance interface pages 500 rows at a time.

### Batch 1 — first manual verification and corrections (2026-12-18)

**Manual results reported by the user** (before the corrections below): ESLint passed; TypeScript 2 errors (`report-service.ts` restricted-project accumulator); `session-math` 13/13, `reports` 11/11, `database` 30/30, `entries` 25/25, `db-hardening` 17/17 passed; full suite 1,074 passed, 2 failed (1,076; 80 of 82 files; 211.15 s). Migration 0013 not applied to the development database; 0011 and 0012 remain unconfirmed there (last confirmed state: 0000–0010; the development database had no `chronexa_app` role). The backend is **not** verified as a whole.

Corrections:

- **TypeScript:** the restricted-project bucket in `byProject` was a `let … | null` re-assigned from itself inside the loop; TypeScript narrowed it to `null` there (`never` after `?.`). Now a typed list summed with `addTotals`; same figures.
- **Failed tests (fixtures):** `budgets` "archived projects are read-only" and `concurrency` "project archive vs creation and vs edit" archived open projects, which `project_archived_closed_ck` refuses (archive needs completed or cancelled). Both now complete the project first (`completeProject`); the race still blocks the write on the archive's lock and now also asserts the archive committed.
- **Strict future-session rule:** the 5-minute tolerance added earlier was not approved and is removed (service and 0013). The service now judges future dates and session ends against the transaction's `now()`, the clock of the guards.
- **0013 integrity:** session changes need their entry written in the same transaction (version and lifecycle rules can no longer be skipped by swapping sessions of equal length); replacement links are checked (same employee, date, duration; other project; same transaction). The timestamp test used here was replaced by a transaction-id test (below).
- **Task privacy in roll-ups:** roll-ups and the "include subtasks" filter follow visible tasks only; `hiddenTasks` removed (it revealed hidden subtasks under a visible task); `allTasksVisible` added (scope-based).
- **Billing inference:** without billing Read, a duration change on a split entry is no longer refused (the refusal revealed the split): it keeps the billable minutes, capped at the new duration. Billing Read without Edit keeps the refusal. **Not approved; replaced by the final policy below.**
- **Reporting completeness:** cross-project totals and the Finance `complete` flag require timesheets.view All and projects.view All (task scope, module settings and field access do not hide entries: they hide task identities, which go to the restricted amount, or whole figures).
- **Concurrency:** limitation 1 (own write vs deactivation) is now reproduced by a test that asserts one side is rolled back whole and reported as a retryable conflict; limitation 2 unchanged and documented.

Backend review (source only) of `budget-service`, `activity-service`, `options-service`, `rollup` and the remaining tests: findings and accepted behaviour are listed in the Batch 1 report; accepted: planned-hours and billing-default versions and activity rows show that a change happened (never the value), as in Projects and Clients; the employee picker is capped at 500 (TS6 must add searchable, paginated project, task and employee pickers).

### Batch 1 — final corrections (2026-12-18)

**Reported by the user:** the manual verification of the corrections above (lint, typecheck, targeted and full tests) passed; the user approved them except the billing duration rule. No test counts were reported for that run. Migration 0013 is still not applied to the development database; 0011 and 0012 remain unconfirmed there.

- **Final billing policy (approved):** changing the effective duration of an existing entry needs billing Edit for every classification, for billing None and Read alike: direct durations, session replacements, overrides and mode switches. The refusal is the same `FIELD_FORBIDDEN` (no values). Creating with the project default, editing other permitted fields and session corrections that keep the duration stay allowed; with Edit, the approved all/none/split rules apply; moves keep duration and billable minutes exactly. Tests: `billing.test.ts` (None, Read, Edit × all billable, non-billable, split; sessions, overrides, mode switch), `session-math.test.ts`; tests that changed durations without billing Edit now use the boss (billing Edit) or a duration-preserving change.
- **Reporting privacy (confirmed):** viewer-specific task tree, `hiddenTasks` removed, restricted-task amounts only from entries in the viewer's timesheets.view scope, own-entry exception limited to the viewer's own rows. Correction: without tasks.view All, planned values summed from subtasks are marked `partial` (scope-based), so hidden planned values never sit in a total shown as complete; actual completeness (`complete`) is assessed separately. Test: `reports.test.ts`.
- **0013 integrity (unapplied, corrected):** "written in this transaction" is judged by the row's `xmin` (`chronexa_time_written_here`), never by a timestamp; the forced `updated_at` was removed. Replacements must be inserted (version 1) by the same transaction; an older or merely updated entry is refused; one replacement per original; a voided original never changes. Tests: `database.test.ts` (lock without write, updated entry as replacement, two originals, failed move leaves nothing).
- **Concurrency:** limitation 1 is reproduced (`concurrency.test.ts`: one side rolled back whole, retryable conflict); limitation 2 (move between tasks vs bulk task change) is documented and **not** reproduced or verified.

**Verification: NOT RUN — Awaiting manual execution by the user.**

### Batch 2 — TS6, TS7, TS8 (2026-12-18)

**Reported by the user before this batch:** the latest manual tests of Batch 1 passed; the previous migration and commit steps are completed; migration 0013 is treated as applied and must not be modified. No counts were reported.

- **TS6 pages:** `/timesheets` (My time: Sunday-first week in company time with previous / this / next week, daily, weekly and by-project totals, own entries; All entries: server filters for date range, employee, client, project, task, mode, billing classification with billing Read, active/voided; server sort and pages of 50; totals), `/timesheets/entries/[id]` (details, sessions, earlier sessions, void status, replacement links, edit / move / void dialogs, activity), `/timesheets/reports` (my time by day, my week by project, employee summary and team week with `view_reports`, project summary with planned vs actual, task summary; ranges of at most 366 days). Sidebar item "Timesheets" (`timesheets.view`). Segment layout authorises before streaming; `error.tsx`; no `loading.tsx`.
- **TS6 pickers:** the fixed 500 / 500 / 1,000 caps of `options-service.ts` are gone. `searchTimeProjects`, `searchTimeTasks`, `searchTimeEmployees`, `searchTimeClients` (20 a page, `hasMore`, no totals), `timeEntryFormContext`, `timeFilterLabels`; read-only actions; `AsyncCombobox` with debounce, latest-response-wins and "Load more". `timeEntryFormOptions` and its action were removed (no caller).
- **TS6 backend additions:** `listEntries` filters `clientId` (visible client; visible projects only) and `mode`; `CLIENT_NOT_FOUND`; picker schemas and constants.
- **TS7 integration:** project page Time tab (actual, billable, non-billable, planned vs actual, task lines, employees, recent entries, log time, planned hours, billing default switch, planned-hours and billing-default history; read-only notice for archived projects or clients); task page Time tab (own and subtree in the viewer's tree, planned and variance, recent entries, log time with project and task preselected, planned hours and history); dashboard "My time" widget (today, this week, team week with `view_reports` above Own, partial flagged) and area card. Audit labels for time actions.
- **Tests written (NOT RUN):** `server/modules/timesheets/tests/pickers.test.ts` (pagination beyond one page, search, scope, archived, Tasks off, eligibility, filter employees, clients, form context, filter labels, client and mode filters), `features/timesheets/lib/time.test.ts` (hours and minutes, sessions), `test/http/timesheets.test.ts` (anonymous, refused before streaming in HTML and RSC, member access, 404s, hidden data through URL filters, historical own entry, billing figures only with billing access, project/task/dashboard integration, Tasks and Timesheets module switches, revocation), `test/server-client-boundary.test.ts` (no `loading.tsx`; timesheet pages use only components from client modules).
- **TS8 review (source only, `/chronexa-review` checklist):** findings fixed in this batch — the picker's empty state never showed when a "None" item existed (fixed); variances were shown next to partial totals (now hidden unless both figures are complete); the client filter could have tied own historical entries of hidden projects to a client (restricted to visible projects); type casts avoided in the new code. Accepted: OFFSET paging in pickers; the entry form's browser checks mirror the server but the server decides. No schema change; 0013 and the migration metadata untouched.
- **Limitations kept:** two deadlock patterns (DATABASE.md "Timesheets lock order"; rolled back whole and retryable; not deadlock-free); savepoint limitation of the 0013 `xmin` checks; reports at most 366 days; Finance interface 500 rows a page.

**Verification: NOT RUN — Awaiting manual execution by the user.**

### Batch 2 — first manual verification (2026-12-18)

**Reported by the user:** TS6–TS8 committed (`feat(timesheets): complete time tracking UI, reports and project integration`). ESLint passed; TypeScript passed; tests 1,106 of 1,107 passed (83 of 84 files; 227.53 s). HTTP tests and the production build were not reached.

- **Failure:** `pickers.test.ts` "employee picker > entry purpose needs a project; filter purpose lists only employees with visible entries" expected `["Has Entries"]`, received `["Has Entries 57"]`.
- **Root cause (test data, not production):** `createUser` (`test/fixtures.ts`) stores names as `<name> <counter>`. The picker returned the right employee.
- **Correction:** the assertion now compares the exact list of `{ userId, name }` with the fixture's id and stored name (still exactly one row: the employee with visible entries; the employee without entries excluded; the Own-scope assertion already compared ids). No other hard-coded fixture names in that test. No production change.

**Verification of the correction, HTTP tests, production build and browser checks: NOT RUN — Awaiting manual execution by the user.** The module is not yet fully verified.

## Finance & Payment Management (branch `feat/finance-payment-management`, 2026-12-19)

Plan approved with corrections (decisions D1–D27, [plans/finance.md](plans/finance.md)). **Implementation (FN1–FN8, FN10) and automated verification complete**; FN9 deferred. Limitations and release requirements: "Final review and verification" below.

### Batch 1 — FN1–FN5 (completed; verified manually by the user)

- **FN1 decisions and docs:** `docs/plans/finance.md`; BUSINESS_RULES (Finance rules; open decisions 2, 3, 4 resolved, 9 partly); PERMISSIONS (Finance section; Timesheets Finance interface); DATABASE ("Finance (migration 0014)", lock order); SECURITY (Finance data; interface text).
- **FN2 schema:** `server/modules/finance/schema.ts` (9 tables, 4 enums); custom guard SQL (now part of migration 0014); runtime privileges; test reset; `payment_method` reference category; active currency set (`finance_currency`, USD seeded).
- **FN3 core:** registry module `finance` (disabled by default, depends on Projects; 12 actions; field groups revenue, fees, costs, salary, references; audit scope and redaction); scope SQL; error mapping; `lib/money.ts` (BigInt decimals); `calc.ts`.
- **FN4 pricing:** finance settings (billing months, contract USD rate), Finance-only pricing changes after financial records (database guard on `project_pricing`; Projects maps the refusal), rate periods, task prices, amount due and contract valuation, project summary (one REPEATABLE READ snapshot). Timesheets `timeQuantitiesForFinance`: no billing Read → null billable minutes; optional range for a project; runs in the caller's transaction.
- **FN5 ledger:** fee rules (precedence, basis, snapshots, preview), payments, refunds, exemptions, void and void + replacement, idempotency, duplicate-reference and overpayment confirmations, lists and details, Server Actions (`server/modules/finance/actions.ts`).
- **Tests written:** `finance/tests/` — `calc.test.ts`, `database.test.ts`, `pricing.test.ts`, `fees.test.ts`, `ledger.test.ts`, `concurrency.test.ts`, `permissions.test.ts`; Timesheets `reports.test.ts` updated; registry order test updated.
- **Migration:** 0014 generated by the user and finalised on 2026-12-19 (see the corrections below). 0000–0013 untouched. Do not apply 0014 before manual tests, backup and restore checks.
- **Known limits:** lock order not claimed deadlock-free; `xmin` checks fail closed inside savepoints; single-developer cost inference accepted (D26); refunds need fees Edit; voids need revenue Edit; list pages use OFFSET.

### Batch 1 — first manual verification and corrections (2026-12-19)

**The user's results (before the corrections):** lint 3 warnings; typecheck failed; focused tests 316 passed, 34 failed; full tests 1198 passed, 35 failed of 1233 (84 files passed, 7 failed); production build failed at type checking; HTTP tests blocked by the build.

**Root causes of the 35 failures** (attributed by source review; the raw test output was not available to Claude):

| Cause                                                                           | Failures | Kind             |
| ------------------------------------------------------------------------------- | -------- | ---------------- |
| Migration 0014 had no guard SQL yet (only the generated schema)                 | 22       | migration step   |
| Test boss had `settings.manage` without its prerequisite `settings.view`        | 9        | fixture          |
| Tests archived open projects (`project_archived_closed_ck`)                     | 2        | fixture          |
| Roll-up: a missing price below an explicitly priced task made the total partial | 1        | production bug   |
| Reference-data test used `payment_method` as an unknown category                | 1        | outdated fixture |

**Migration 0014:** generated part reviewed (9 tables, 4 enums, no change to existing tables); the missing statement breakpoint and the guard SQL appended; the draft deleted after a check that every function, trigger and message was transferred. Guard corrections made during the review: generated USD columns no longer make every void look like a change; payments, exemptions and rate periods must use the project's contract currency; a cost snapshot of the current entry version must match its duration, date and task; the pricing guard also requires READ COMMITTED.

**Production corrections:** roll-up reasons only from tasks that count; corrections stay possible on projects that became non-billable (D18); neutral refusals for payments, prices and Projects pricing edits; `contractCurrency` in the revenue field group; no contract value while the valuation is incomplete; fee preview refuses hidden tasks; BigInt constructors instead of literals (ES2017 target); fee rule typing; unused variables removed.

**Tests:** fixtures corrected; regression tests added for every correction above, for Finance disabled after history, refund before void, and parallel corrections (final ledger state checked, not only the error).

**Remaining limits:** someone who may record payments but not read pricing still learns from a refusal that the project takes no payments (decision open); the limits listed above.

**Verification of the corrections:** completed manually by the user, who reports Batch 1 as verified and 0014 as applied (committed as `ec4a64c`). No figures were given to Claude.

### Batch 2 — FN6, FN7 (backend) and FN10 source review (2026-12-19, completed)

**Implemented:**

- **FN6 salaries and costs:** `salary-service.ts` (add, correct, void, history) and `cost-service.ts` (synchronisation, recalculation, cost sums). Timesheets code paths are unchanged; a time change only makes a snapshot missing or stale.
- **FN7 reports:** `report-service.ts` (cash, project, task, employee cost and contract reports). `valuation-service.ts` now calculates many projects with one query per kind of input; the project summary uses the same code.
- **Timesheets interface:** `financeTimeAccess` and `billableMinutesForFinance` (sums per project and day) in `public-api.ts`.
- **Server Actions** for all of these. No pages.
- **Privacy correction to Batch 1:** the project summary returned net after fees to a viewer with fees Read but without revenue Read, which gave away the received amount. It is now withheld.
- **Migration:** none needed; 0014 and earlier are untouched.

**Tests written:** `salaries.test.ts`, `costs.test.ts`, `reports.test.ts`; additions to `calc.test.ts` and Timesheets `reports.test.ts`.

**Not built:** pages (FN8, excluded from this batch), exports (FN9, open decision), project base charge, as-of outstanding, cost allocation to marketplaces and methods, a Finance activity view for salary events.

**Known limits:** costs stay missing until someone synchronises them; a salary correction is linked through the audit entry only; reports cover at most 366 days (ten years by year); lock order not claimed deadlock-free; cost inference for a single developer (D26).

**Verification:** reported by the user as verified and committed (`d9a740c`). No figures were given to Claude.

### Batch 3 — FN8 pages, integrations and final source review (2026-12-19, completed)

**Implemented:**

- **Pages:** `/finance` (overview), `/finance/payments` and `/finance/payments/[transactionId]`, `/finance/reports`, `/finance/fees`, `/finance/salaries`, `/finance/costs`, `/finance/currencies`; sidebar item.
- **Forms:** payments, refunds, exemptions, voids and linked corrections (request id per form, confirmation of warnings, version checks), billing settings, rate periods, task prices, fee rules, currencies, salaries, synchronisation and recalculation.
- **Integrations:** Finance tab on projects and tasks; dashboard widget and card.
- **Services:** `options-service.ts`, `activity-service.ts`, `balanceReport`, `getTaskPrice`; audit summary for cost synchronisation.
- **Migration:** none; 0014 and earlier are untouched. No permission granted to any role.

**Source review corrections (Batches 1–2):** a contract USD rate survived a change of the contract currency and could be saved without pricing; a transaction's currency was sent without revenue Read while the contract currency was not; a synchronisation left no audit event; the fee preview ignored an entered marketplace fee; task pages were not refreshed after Finance changes.

**Tests written:** `ui-services.test.ts`, additions to `pricing`, `fees`, `costs` and `permissions` tests; `features/finance/lib/*.test.ts`; `test/http/finance.test.ts`; `test/server-client-boundary.test.ts`.

**Known limits:** time of an archived project that was never synchronised keeps its cost missing until the project is restored; overview balances and contract values cover at most 2,000 projects; at most 500 fee rules are listed; a task page calculates the whole project's task report; task payments are shown for the task itself, not its subtree; only payments, refunds and exemptions have request ids (other writes rely on versions and unique constraints).

**Deferred:** exports (FN9), project base charge (D7), as-of outstanding, cost allocation to marketplaces and methods, charts.

**First manual verification (by the user):** failed: 2 TypeScript errors, 3 failing tests, 2 lint warnings.

**Corrections (2026-12-19):**

- **Contract USD rate:** every currency change, in Projects too and with Finance disabled, now clears the rate in the same transaction (`finance/contract-rate.ts`), after the pricing write so that the 0014 guard is not bypassed. Saving a rate names the currency it was entered for.
- **Cost synchronisation** skipped no archived projects, against D17 and unlike recalculation. It now leaves them as they are and reports it.
- **Confirmation tokens:** other Base64URL texts of the same signature bytes, and a time with leading zeros, were accepted. Only the issued text is valid now. No binding or expiry check could be avoided.
- **Fee preview:** a processing fee after an unknown marketplace fee is unknown, no longer calculated on the gross. The failing preview test had rules but no marketplace or method on the payment, so no rule applied.
- **Others:** nullable USD fee on the payment page; generated name in the employee picker test; unused test variables.

### Final review and verification (2026-12-19)

**Automated verification of `1c4468b`, run manually by the user (not by Claude):**

| Check                 | Result                                                     |
| --------------------- | ---------------------------------------------------------- |
| TypeScript            | Passed                                                     |
| ESLint                | Passed without warnings                                    |
| Focused tests         | 370/370 passed (also part of the full suite)               |
| Full test suite       | 1323/1323 passed                                           |
| HTTP tests            | 205/205 passed                                             |
| Total automated tests | 1528 passed (full suite and HTTP; focused tests not added) |
| Production build      | Passed                                                     |
| Dependency audit      | Only the previously known moderate esbuild advisory        |

After these runs only documentation and one code comment (`finance/scope-sql.ts`) changed.

**Not confirmed:** manual browser testing; verification with the actual non-owner runtime database role.

**Final source review of the branch against `main`:** no Critical or High finding; ready to merge with documented limitations. M1 and L1–L3 are tracked in [plans/finance.md](plans/finance.md), "Final review findings"; L4 (a comment) is corrected.

**Required before live financial operations:**

- [ ] M1: decide and implement what a balance below zero means when the project has exemptions. The approved formula is unchanged.
- [ ] Deploy in the order of [DATABASE.md](DATABASE.md), "Deploying migrations 0014 and 0015", including the check with the actual runtime role before any production traffic.
- [ ] Manual browser testing of the Finance pages.

**Future improvements:** L1 (corrections with deactivated items), L2 ("Paid" with nothing due), L3 (2,000-project limit).

**Deferred:** exports (FN9), task-based base charge (D7), historical as-of outstanding, cost allocation to marketplaces and payment methods, charts.

## Zoho Tags & Commission (branch `feat/zoho-tags-commission`, 2026-12-19)

Plan and decisions D1–D19: [plans/zoho-tags-commission.md](plans/zoho-tags-commission.md).

### Batch 1 — ZT1–ZT8, backend (completed 2026-12-19)

- **ZT1** decisions recorded. **ZT2** schema (six tables), registration, runtime privileges, test reset, guard SQL draft. **ZT3** registry module, scopes, field groups, audit scope and redaction. **ZT4** rates and exact split. **ZT5** create, edit, list, details, duplicate warnings, form choices. **ZT6** status changes, commissions, reversals, corrections. **ZT7** tag and commission reports, own commissions, activity. **ZT8** tests in `server/modules/tags/tests/`: calc, tags, commissions, database, concurrency, permissions, reports.
- Changed outside the module: `db/index.ts`, `drizzle.config.ts`, `db/provisioning/runtime-privileges.sql`, `test/db.ts`, `server/core/registry/index.ts` and its test, `features/access/lib/labels.ts`.

**Migration 0015:** generated by the user, then completed on 2026-12-19. The generated part was inspected: three enums, six tables, no change to an existing table. All guards were appended (13 functions, 18 triggers), the transfer was compared with the draft, and the draft was deleted. 0000–0014 and their snapshots are unchanged.

**Source review after generation, corrected before any run:**

- Direct SQL could undo a tagging, change the customer and tag again in one transaction without reversing the commission. A pending tag with an unreversed commission can no longer be changed.
- Direct SQL could record a "corrected" reversal without a replacement and then disassociate or undo. Every corrected commission now needs its replacement at commit.
- Both reports validated the input before checking the permission; the permission now comes first.
- Two database tests added for the first two points. The services never did either.

**First manual run (user):** Prettier, type check, lint and build passed; HTTP tests 205/205; focused tests 159 of 162; full suite 1420 of 1423. The three failures were test setups that archived an open project, which `project_archived_closed_ck` correctly refuses. The tests now complete the project first, and also check that a refused write leaves the tag, its history, developers, ledger and audit entries unchanged. No production code or migration changed.

**Final verification (run by the user, 2026-12-19):** passed. ZT1–ZT8 are completed.

| Check            | Result                                              |
| ---------------- | --------------------------------------------------- |
| Prettier         | passed                                              |
| TypeScript       | passed                                              |
| ESLint           | passed                                              |
| Focused tests    | 162/162                                             |
| Full test suite  | 1423/1423 in 104 files                              |
| HTTP tests       | 205/205 (before the test correction, not run again) |
| Production build | passed (before the test correction, not run again)  |

**Operational checks of the development database (user, 2026-12-19):** details in [DATABASE.md](DATABASE.md), "Migrations 0014 and 0015 in the development database".

- [x] Dependency audit: only the known moderate esbuild advisory (GHSA-67mh-4wv8-2f99, see [SECURITY.md](SECURITY.md)).
- [x] Migrations 0014 and 0015 applied: 16 history records, both hashes match.
- [x] All 15 Finance and Tags tables, the three Tags enums and the 18 enabled Tags triggers exist.
- [x] Local role: a single owner, `chronexa`; no grants needed.
- [x] Backup file taken (`chronexa-before-finance-tags-20261219-161107.dump`).
- [ ] Restore of that backup: a restore database exists, but no result of the restore was supplied.
- [ ] Runtime privileges checked with the actual non-owner role (`chronexa_app`). Required before production.

Finance finding M1 stays open and must be resolved before live financial operations. Batch 2 (ZT9–ZT12): see below.

### Batch 2 — ZT9–ZT12, pages and integrations (completed 2026-12-19)

No schema, migration or dependency change. Committed as `aa50434`.

**First manual run (user, 2026-12-19):** type check, lint and production build passed; focused Tags tests 124/124 in 9 files; full suite 1452/1452 in 107 files; HTTP tests 214/217. The three failures had one cause in the fixtures of `test/http/tags.test.ts`: tags of the same client and application need the duplicate warning confirmed, the helper did not confirm it, and it returned a null id. The helper now confirms that one warning and throws when no tag was created. No production code or assertion changed.

**Verification after the fixture correction (user, 2026-12-19):** passed. Where no count is given, none was reported.

| Check                  | Result                                           |
| ---------------------- | ------------------------------------------------ |
| TypeScript             | passed                                           |
| ESLint                 | passed                                           |
| Focused tests          | passed (124/124 in 9 files in the first run)     |
| Full test suite        | passed (1452/1452 in 107 files in the first run) |
| HTTP tests             | passed after the fixture correction              |
| Production build       | passed                                           |
| Manual browser testing | completed successfully                           |

**Branch review (2026-12-19, source review):** no Critical, High or Medium finding; four Low findings corrected:

- The Tags tab of a task did not say that tags are read-only when only the client is archived (nothing could be written). `getTask` now returns `clientArchived`, as the project does, and the page uses it.
- Tests added for an archived client with a completed, not archived project: create, edit, status change and correction are refused and nothing changes; `getTask` reports the archived client without naming a hidden one; both Tags tabs show the notice over HTTP.
- HTTP test added for Tags permissions revoked during a session: pages, tabs and Server Actions.
- Documentation brought up to date.

**Tests, type check, lint and build after these corrections: NOT RUN — Awaiting manual execution by the user.** The results above are from before them.

- **ZT9** Server Actions (`server/modules/tags/actions.ts`) and the services behind the pages: sections, offered operations, form context, pickers, filter names, rate preview, pending summary.
- **ZT10** Pages `/tags`, `/tags/[tagId]`, `/tags/commissions`, `/tags/reports`, `/tags/rules` with their dialogs.
- **ZT11** Sidebar, project and task Tags tabs, dashboard cards. Roles and Modules administration lists Tags from the registry, without a change.
- **ZT12** Tests (`actions.test.ts`, `ui-services.test.ts`, `features/tags/lib/labels.test.ts`, `test/http/tags.test.ts`, boundary test), source review, documentation.
- Changed in Finance for reuse, no formula touched: `form-dialog.tsx` (generic confirmed submit; the lost-connection text is general), `filters.tsx` (text and developer filters, own loaders), `admin-forms.tsx` (one export).

**Source review, corrected before any run:** the project picker validated its input before checking the permission; the rates page treated a retired or future global default as one in force; several header buttons were spread apart; "Edit" was offered on a closed tag with nothing left to edit.

**Known limitations:** tagging again after an undo needs developers who are eligible now; a pending tag can still be tagged after its application was deactivated; with Tasks disabled, task-linked tags are hidden; a duplicate refusal tells that a record exists, not where; corrections change earlier months; equal shares allow inference; `change_status` can earn its user a commission; Finance profit excludes commissions; deadlocks are rolled back and can be retried, not excluded.

**Earlier state, before 0014 and 0015 were applied (read by the user, 2026-12-19):** 14 records, 0000–0013. 0011, 0012 and 0013 are applied with matching SHA-256; the 0008 mismatch is unchanged. **0014 is not recorded as applied**, which contradicts the Finance Batch 1 entry above; that entry is kept as it was reported. The outdated notes about 0011 and 0012 are corrected. No record is inserted by hand and 0014 is not edited.

## Client Portal (Module 13, branch `feat/client-portal-meeting-requests`, 2026-12-19)

### Phase 13.1 — database, registry, permissions

- Migration 0016 (`0016_client_portal_foundation`): five portal tables, `client.portal_enabled`, `project.visibility`, portal guards, and narrow visibility-only exceptions in four existing guards. Details: [DATABASE.md](DATABASE.md), "Client portal foundation".
- Optional module `portal` (off by default) and three publishing permissions; no role receives them. Details: [PERMISSIONS.md](PERMISSIONS.md), "Portal and client visibility".
- Audit actor type `portal` (type only; the column is text). Runtime grants for the new tables.
- Owner decision: task and milestone visibility may change in completed and cancelled projects (not archived ones); restoring a client never restores its portal.
- Tests: `server/modules/portal/tests/{database,permissions}.test.ts`, `server/core/registry/tests/registry.test.ts`.
- Committed as `d37eb2b`.
- Verification (run by Claude at the user's request, 2026-12-19): type check and lint passed; full suite 1492/1492 in 109 files; production build passed; HTTP suite 219/219 in 9 files. Migration 0016 applied to the local development database with a matching SHA-256 (`63ab9da0…`), so the file must not be edited; backup `chronexa-before-client-portal-20261219-231020.dump` (restore not tested). Not deployed.

### Phase 13.2 — staff-side portal management

**Done.** Reported by the owner: 595 directly affected tests, full suite 1,530, HTTP suite 219, type check, lint, Drizzle schema check and production build passed; manual UI checks confirmed. Committed as `fd87d49`.

- Client creation: "Enable Client Portal" (off by default) creates the client, the portal identity and the access in one transaction, then sends the activation email.
- Client page, Portal tab: status, address, authorised emails, activation email, last login, portal activity; enable, disable, add, deactivate, reactivate, remove, resend.
- Visibility: "Visible to Client" in the project form and quick controls for projects, tasks and milestones; enforced with `projects.manage_visibility`, `tasks.manage_visibility` and `tasks.manage_milestone_visibility`.
- Audit: nine `client.portal_*` actions, `project.visibility_changed`, `task.visibility_changed`, `milestone.visibility_changed`; archiving records that the portal was switched off.
- No migration and no dependency change.
- Tests written: `server/modules/portal/tests/{access-service,visibility}.test.ts`. The shared test grants "every project action" and "every task action" now include the visibility permissions.
- Behaviour change: employees who published tasks or milestones need the new permissions.

### Phase 13.3 — magic-link sign-in, sessions, revocation

**Implemented; one HTTP test corrected and awaiting a re-run.** Reported by the owner: type check, lint, Drizzle schema check, 144 portal tests, full suite 1,607 and production build passed; HTTP suite 236 passed, 1 failed (`test/http/portal.test.ts`, module switch).

- Cause: the test switched the module back on while the server was still handling the login request made with the module off, so that request could find it on and send a link. The test now waits for the request to finish and checks that no email or token was created. No application behaviour changed.
- The corrected HTTP test and the extended cleanup test (29 and 31 days): **NOT RUN — Awaiting manual execution by the user.**

- Login page, emailed single-use link, confirmation page, 60-minute session with its own cookie, company choice and switching, welcome page, sign-out.
- Sessions and unused links end with disabling a portal, archiving, deactivating, removing, switching the module (or Projects or Clients) off, and the new staff action "Sign out" (`portal.revoke_sessions`).
- `AuthProvider` moved from the root layout to the staff layouts; `proxy.ts` passes `/portal` through. The invitation endpoints share their guards with the portal (`server/core/public-endpoint.ts`, code moved unchanged).
- The Portal tab labels the last login "any company". Deactivating now asks for confirmation, because it signs the person out.
- No migration, dependency or environment variable. `docker-compose.yml`: `stop_grace_period: 45s`.
- Tests written: `server/modules/portal/tests/{login,revocation}.test.ts`, `test/portal-separation.test.ts`, `test/http/portal.test.ts`, and cases in `server/core/tests/trusted-proxy.test.ts`. Manual browser checks: [plans/client-portal.md](plans/client-portal.md).
- Owner decision (2026-12-20): expired tokens and sessions are deleted 30 days after they expire; audit and access history stay.
- Findings of the owner's browser test (2026-12-20), tests written for them **NOT RUN — Awaiting manual execution by the user.**:
  - No projects in the portal: not a defect. Project pages are Phase 13.4; the welcome page is all there is until then.
  - `FIELD_FORBIDDEN` on a project page: a Timesheets defect, older than Module 13. The page asked for the billing default history for everyone with `timesheets.view_activity`; the service rightly refuses it without billing Read. The page now asks only with billing Read. The service and all permissions are unchanged.
  - "Disabled portal still works": not reproduced. The local audit log shows that the disabled client and the signed-in person were unrelated. No code change; HTTP tests added for a disabled portal and for a person with two companies.
- Committed as `a5d3ebc`; the project page fix as `5c0ec5c`. Reported by the owner (2026-12-20): completed and tested.

### Phase 13.4 — client dashboard and project pages

**Implemented, tested by the owner and committed as `57ef3ec` and `b505a29`.**

- Enhancement (2026-12-20): expandable task hierarchy with progress per task, same rule as the project (BUSINESS_RULES "Progress of one task for clients"). Tests extended. Committed as `b505a29`.
- Dashboard per company and project page, read-only: rules in [BUSINESS_RULES.md](BUSINESS_RULES.md) "Client portal", data protection in [SECURITY.md](SECURITY.md) "Client portal project data", files and manual checks in [plans/client-portal.md](plans/client-portal.md).
- Client-safe queries in `server/modules/portal/query-service.ts`; billable sums in `server/modules/timesheets/portal-hours.ts`. No migration, dependency, environment variable or endpoint. Staff services and permissions unchanged.
- The brief's "client-safe description" does not exist as a field. Descriptions stay hidden; the client notes are shown.
- Tests written: `server/modules/portal/tests/query.test.ts`, new cases in `test/http/portal.test.ts` and `test/portal-separation.test.ts`.
- Not started: Phase 13.5. Keep the module off in production until the owner approves it.

### Phase 13.4.1 — client task pages

**Implemented and committed by the owner as `cb87dd1`.**

- Task names in the portal open `/portal/[clientId]/projects/[projectId]/tasks/[taskId]`, read by `getPortalTask` in `query-service.ts`. It uses the project page's tree, progress and hours. No migration, dependency or endpoint.
- Open decision then: tasks had no text for clients. Settled by Phase 13.4.2.
- Tests written in `query.test.ts`, `test/http/portal.test.ts` and `test/portal-separation.test.ts`. Manual checks in [plans/client-portal.md](plans/client-portal.md).

### Phase 13.4.2 — client notes of tasks and subtasks

**Implemented and committed by the owner as `c198c03`. Included in the final verification below. Application of migration 0017 not confirmed.**

- Field `task.client_notes`, permission `tasks.manage_client_notes` (granted to no role), service `client-notes-service.ts`, section in the task form and on the task page, "Client Update" in the portal, audit action `task.client_notes_changed` without the text.
- Owner's first run (2026-12-21) found two failures, corrected and **NOT RUN again**: a type error in the notes-only schema (`nullableMultiline` is now the required form, `optionalMultiline` wraps it), and a test that expected `FORBIDDEN` where a missing `tasks.view` rightly gives `MISSING_PREREQUISITE`. No permission rule changed.
- Tests: new `server/modules/tasks/tests/client-notes.test.ts`; extended `query.test.ts`, `permissions.test.ts`, `registry.test.ts` and `test/http/portal.test.ts`.

### Phases 13.5 and 13.6 — security review, final review, release preparation (2026-12-21)

**Implemented, awaiting the owner's final verification. All checks: NOT RUN — Awaiting manual execution by the user. Not committed, not deployed.**

Source review of the whole module: authentication, sessions, revocation, company isolation, visibility, privacy, permissions, audit, limits, migrations and privileges. No Critical or High finding. Fixed:

- **Client notes in lists** were sent in full, although three lines are shown: up to 10,000 characters for each of up to 1,000 tasks. The query now cuts them to 1,000 characters at a space; the page of a task gives them in full. Stored notes are unchanged.
- **Server log:** an unexpected database error in a Server Action was logged with the values of the query (possibly emails or notes). It now logs only the database's message (`server/core/action-result.ts`, all staff modules).
- **"Enable the client portal?"** did not say that the primary contact may get access besides the listed addresses, or that a deactivated one does not.
- **Long names without spaces** could run out of project cards and company buttons.

Tests written: shortened notes, more than 1,000 tasks, `server/core/tests/action-result.test.ts`, framing and caching headers of protected and "not found" pages (HTTP). No migration, dependency, environment variable or permission.

Open: the final verification, the check of the production runtime role, and the owner's approval to release. Limits: [plans/client-portal.md](plans/client-portal.md) "Known limits". Module 14 (meeting requests) is not started.

### Phase 13.6.1 — task pages above 1,000 tasks (2026-12-23, approved by the owner)

**Implemented, awaiting the owner's verification. All checks: NOT RUN — Awaiting manual execution by the user. Not committed.**

- Top-level tasks past the first 1,000 had no link. Project and task pages now list their tasks in pages of whole tasks (`?page=`), at most 1,000 tasks a page with subtasks; rules in [BUSINESS_RULES.md](BUSINESS_RULES.md), design in [plans/client-portal.md](plans/client-portal.md) "Task pages".
- `server/modules/portal/query-service.ts`: one read of the visible tasks per request (without notes), the subtree figures computed once, notes read only for the tasks on the page. `getPortalProject` and `getPortalTask` take a page and return it with the number of pages. No migration, dependency, permission or endpoint.
- Screens: `Pager` in `portal-project-parts.tsx`, used by the dashboard, the project page and the task page.
- Tests: "task pages" in `server/modules/portal/tests/query.test.ts` (exactly 1,000, more, first and last page, invalid numbers, internal tasks, subtasks kept together, a task larger than a page, archived, other companies, progress and hours on every page); invalid page numbers in `test/http/portal.test.ts`.
