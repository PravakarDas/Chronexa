# Security

Dependency status, trusted reverse proxy configuration, authentication rate limiting, database accounts, container secrets, verification results and accepted limitations. Last reviewed 2026-12-15 (dependency security upgrade). Update this file whenever a dependency, proxy, cookie or rate-limit setting changes.

## Dependency status

Audited with `pnpm audit` against the GitHub Advisory Database on 2026-12-15.

|                     | Before                                       | After          |
| ------------------- | -------------------------------------------- | -------------- |
| `pnpm audit`        | 97 (8 critical, 54 high, 29 moderate, 6 low) | 1 (1 moderate) |
| `pnpm audit --prod` | 74 (7 critical, 39 high, 22 moderate, 6 low) | 1 (1 moderate) |

Direct upgrades (exact pins stay exact):

| Package              | Before  | After   | Why                                                                                                                                                                                                                     |
| -------------------- | ------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `next`               | 16.2.2  | 16.4.6  | 42 advisories, including image-optimizer RCE/SSRF (`/_next/image` is public), Server Action DoS and proxy bypasses. 16.4.5 is the first version that fixes all of them.                                                 |
| `eslint-config-next` | 16.0.7  | 16.4.6  | Matches Next.js; brings eslint-plugin-react-hooks 7.1 (see below)                                                                                                                                                       |
| `better-auth`        | 1.5.6   | 1.7.30  | 15 advisories. GHSA-965c-763c-88jm (OAuth state accepted as a magic-link token) and GHSA-r4xp-prcw-77qf are fixed only in 1.7.7+, which is required before magic links. No auth table changes between 1.5.6 and 1.7.30. |
| `drizzle-orm`        | 0.44.7  | 0.45.4  | GHSA-gpj5-g38j-94v9 (identifier escaping); required by Better Auth 1.7 (`^0.45.2`)                                                                                                                                      |
| `drizzle-kit`        | 0.31.10 | 0.31.11 | Patch release                                                                                                                                                                                                           |
| `zod`                | 4.3.6   | 4.6.7   | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on large arrays, even with `.max()`)                                                                                                                                             |
| `nanoid`             | 5.1.7   | 5.1.16  | GHSA-xwg4-73v4-xw9w, GHSA-28wg-ghj8-5hjv                                                                                                                                                                                |
| `tsx` (dev)          | 4.21.0  | 4.23.16 | Moves esbuild to 0.28.x (GHSA-g7r4-m6w7-qqqr)                                                                                                                                                                           |

React and React DOM stay on 19.2.0 (matching; not affected). Transitive packages (postcss, sharp 0.35.6, kysely 0.29.9, brace-expansion, minimatch, js-yaml, cross-spawn, Babel, typescript-eslint and others) were refreshed within their existing ranges with `pnpm update --depth Infinity <names>`. No `audit --fix` and no force options were used.

Two overrides, in `pnpm-workspace.yaml`:

| Override                | Reason                                                                                                                                                                                                                                                                                                                           | Remove when                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `browserslist: ^4.29.6` | GHSA-c83g-rgw3-j3cx, GHSA-73wf-gq98-2v4g. A dependent pinned 4.28.2 in the lockfile. Build-time only (Babel targets via styled-jsx). Same major version.                                                                                                                                                                         | `pnpm why browserslist` shows only patched versions without the override |
| `semver@6: ^6.3.2`      | GHSA-rfgr-cjwv-66j6 (vulnerable `>=6.0.0 <6.3.2`). 6.3.1 via Babel (`next > styled-jsx > @babel/core`, `@babel/helper-compilation-targets`) and ESLint plugins; **present in the standalone build**. Same major; semver 7.x unaffected. Added 2026-12-16; verified by the user (standalone output now has 6.3.2 and 7.8.6 only). | `pnpm why semver` shows no 6.x below 6.3.2 without the override          |

### Remaining advisory (accepted temporarily)

| Field                  | Value                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Advisory               | GHSA-67mh-4wv8-2f99: esbuild's development server accepts requests from any website and returns the response                                                                                                                                                                                                                                                                               |
| Severity               | Moderate                                                                                                                                                                                                                                                                                                                                                                                   |
| Installed              | esbuild 0.18.20                                                                                                                                                                                                                                                                                                                                                                            |
| Path                   | `drizzle-kit > @esbuild-kit/esm-loader > @esbuild-kit/core-utils > esbuild` (also listed under `better-auth` because Better Auth declares drizzle-kit as a peer)                                                                                                                                                                                                                           |
| Reachable in Chronexa? | No. drizzle-kit uses this esbuild only to load `drizzle.config.ts` when a developer runs `db:generate`, `db:migrate`, `db:push` or `db:studio`. It never starts esbuild's `serve` mode, the vulnerable component. It is not in the production image: the Next.js standalone output contains no esbuild, drizzle-kit, tsx, vite, vitest, eslint or typescript (checked in the built image). |
| Why accepted           | No stable drizzle-kit 0.31.x release drops `@esbuild-kit`. The fix is in the drizzle-kit 1.0 beta line, and the upgrade policy excludes beta versions. An override would force an esbuild major the loader was not built for.                                                                                                                                                              |
| Future resolution      | Upgrade to drizzle-kit 1.0 once stable, then confirm `pnpm audit` is clean. Review at every dependency update.                                                                                                                                                                                                                                                                             |

### Lint rule introduced by the upgrade

eslint-plugin-react-hooks 7.1 reports `react-hooks/set-state-in-effect` as an error. Eight starter UI spots were fixed without disabling the rule: `useSyncExternalStore` for browser-only state (mounted flag, viewport, season, stored font), state adjustment during render in the colour picker, and a `useId`-derived skeleton width. Two unused files (`components/ui/carousel.tsx`, `hooks/use-debounced-callback.ts`) were removed.

## Trusted reverse proxy and client IPs

Next.js does not expose the TCP peer address to route handlers, Server Components or Server Actions, so the client IP can only come from a header. Headers are written by whoever sends the request, so they are trusted only under one rule set, implemented once in [`server/core/trusted-proxy.ts`](../server/core/trusted-proxy.ts) and used by:

- **Audit log**: `server/core/request-ip.ts` → `current-actor.ts`.
- **Better Auth sessions and rate limiting**: `app/api/auth/[...all]/route.ts` resolves the IP and passes it in the internal header `x-chronexa-client-ip`. Better Auth reads only that header (`advanced.ipAddress.ipAddressHeaders`). Any client-supplied copy is deleted first.

### Rules

| Situation                                                      | Client IP                                                                                                                                                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUSTED_PROXY_IPS` unset (local development)                  | Unknown. No forwarding header is read (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, the internal header).                                                                                                    |
| `TRUSTED_PROXY_IPS` set                                        | `X-Forwarded-For` is walked from the right. Entries inside a trusted range are skipped, and the first other address is the client. Entries a client put further left are ignored.                                   |
| Malformed entry, more than 20 entries, or only trusted entries | Unknown (fail closed)                                                                                                                                                                                               |
| Behind a proxy and unknown on an `/api/auth` request           | The request is refused with `403 CLIENT_IP_UNAVAILABLE`. It does not fall into one shared rate-limit bucket, so one sender cannot lock everyone out. Real traffic through the proxy always carries a resolvable IP. |

`TRUSTED_PROXY_IPS` is a comma-separated list of IP addresses or CIDR ranges, at most 20. Every entry is validated, and an invalid value stops the server instead of being ignored. Ranges broader than /8 (IPv4) or /32 (IPv6) are refused, because they would also cover client addresses. `TRUSTED_PROXY_HOPS` is no longer used.

### Startup checks

`instrumentation.ts` runs [`server/core/startup-check.ts`](../server/core/startup-check.ts) when the server starts. The server exits with a clear message instead of starting when:

- `TRUSTED_PROXY_IPS` is invalid (any environment);
- in production, `BETTER_AUTH_URL` is missing, or is plain `http` on a non-loopback host;
- in production on a non-loopback URL, `TRUSTED_PROXY_IPS` is not set;
- in production, `DATABASE_URL` is missing or `BETTER_AUTH_SECRET` is missing or shorter than 32 characters;
- `AUTH_SIGN_IN_MAX_ATTEMPTS` or `AUTH_SIGN_IN_WINDOW_SECONDS` is invalid.

A loopback `BETTER_AUTH_URL` (`localhost`, `127.0.0.1`, `[::1]`) keeps `pnpm dev`, local production builds and the isolated HTTP tests working without a proxy.

### Reverse proxy requirements

1. **The proxy must replace `X-Forwarded-For` with the connecting address**, never pass a client's value through. It must also remove `X-Chronexa-Client-IP`.
2. **The app must be reachable only from the proxy.** If clients can reach the app port directly, they can write `X-Forwarded-For` themselves. `docker-compose.yml` publishes the port on `127.0.0.1` only; with a containerised proxy, remove `ports` and use the internal network.
3. Set `TRUSTED_PROXY_IPS` to the proxy's address, for example `127.0.0.1` for a proxy on the same host or the proxy container's address.
4. Serve only https and set `BETTER_AUTH_URL` to the public https URL.

nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;   # replace, never append
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Real-IP "";                   # empty value removes the header
    proxy_set_header X-Chronexa-Client-IP "";
}
```

Caddy (sets `X-Forwarded-For` from the connection and ignores incoming values unless `trusted_proxies` is configured):

```caddy
chronexa.example.com {
    reverse_proxy 127.0.0.1:3000 {
        header_up -X-Chronexa-Client-IP
        header_up -X-Real-IP
    }
}
```

If a CDN or load balancer sits in front of that proxy, list its ranges in `TRUSTED_PROXY_IPS` too, and configure the inner proxy to keep the chain instead of replacing it.

## Authentication rate limiting

Better Auth's built-in limiter, stored in PostgreSQL (`rateLimit.storage = "database"`, table `rate_limit`, migration 0003). Enabled in every environment. Policy in [`lib/auth-rate-limit.ts`](../lib/auth-rate-limit.ts):

| Endpoint                                                              | Limit per client IP              | Configurable                                                                 |
| --------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `POST /api/auth/sign-in/email`                                        | 5 requests per 60 s              | `AUTH_SIGN_IN_MAX_ATTEMPTS` (1–100), `AUTH_SIGN_IN_WINDOW_SECONDS` (10–3600) |
| Other `/sign-in/*`, `/sign-up/*`, `/change-password`, `/change-email` | 3 per 10 s (Better Auth default) | No                                                                           |
| Password reset and verification e-mail endpoints                      | 3 per 60 s (Better Auth default) | No                                                                           |
| Every other auth endpoint                                             | 100 per 60 s                     | No                                                                           |
| `POST /api/invitations/preview` (Chronexa)                            | 20 per 60 s (fixed window)       | No (`PREVIEW_RULE`)                                                          |
| `POST /api/invitations/accept` (Chronexa)                             | 5 per 60 s (fixed window)        | No (`ACCEPT_RULE`)                                                           |
| Invitation emails per employee (resend included)                      | 5 per hour, per employee         | No (`MAX_SENDS_PER_HOUR`)                                                    |

Behaviour:

- Counted per client IP and endpoint (row key `<ip>|<path>`). A limited request gets `429` with `X-Retry-After`, even with the correct password.
- The window restarts once `window` seconds have passed since the last allowed request; rejected requests do not extend it.
- Counters are in PostgreSQL, so they survive restarts and are shared by every app instance (tested with a second server process and a container restart).

Storage cleanup and retention:

- Rows hold only the IP, endpoint path, a counter and a timestamp. No user or e-mail is stored, and changes are not audited.
- Whenever a window restarts, Better Auth deletes every row whose last request is older than the longest configured window (60 s by default). The `rate_limit_last_request_idx` index supports this. In normal use the table therefore holds only the last minute of activity.
- There is no scheduled job. After a quiet period a few stale rows may remain until the next sign-in activity. They can be removed safely at any time:
  `DELETE FROM rate_limit WHERE last_request < (extract(epoch FROM now()) * 1000)::bigint - 3600000;`
- The runtime role has `SELECT, INSERT, UPDATE, DELETE` on `rate_limit` and no `TRUNCATE` or `ALTER` (`db/provisioning/runtime-privileges.sql`, tested).

## Outgoing email

One entry point: `server/core/mail/send.ts` (Nodemailer, generic SMTP). Configuration in `server/core/mail/config.ts`, validated by the startup check:

| Variable                     | Meaning                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SMTP_HOST`                  | Unset = mail disabled (sends fail and the UI says so). **Outside production it must be a loopback address**, so development and tests can never deliver real email. |
| `SMTP_PORT`, `SMTP_SECURE`   | 465 + `true` for implicit TLS; 587 + `false` for STARTTLS.                                                                                                          |
| `SMTP_REQUIRE_TLS`           | Defaults to `true` in production for non-loopback hosts.                                                                                                            |
| `SMTP_USER`, `SMTP_PASSWORD` | Both or neither. Secret store only, never `.env.example` or Git.                                                                                                    |
| `MAIL_FROM`                  | `Name <address>` or a bare address; line breaks are rejected (header injection).                                                                                    |
| `INVITATION_TTL_HOURS`       | 1–168, default 72.                                                                                                                                                  |

- Production refuses to start without `SMTP_HOST` and `MAIL_FROM`.
- Locally, `compose.dev.yml` runs Mailpit on `127.0.0.1:1025` (web UI `http://127.0.0.1:8025`). No live delivery until approved.
- Nothing logs a message body, recipient or transport error text: failures are logged by error code only. Templates HTML-escape every value.
- Links carry their secret in the URL **fragment** (`#token=…`), which browsers never send to a server, so tokens do not reach access logs, proxies or `Referer`.
- Tests: unit and integration tests use an in-memory outbox (`test/mail.ts`). The HTTP tests point the server at an in-process SMTP sink on `127.0.0.1:${HTTP_TEST_SMTP_PORT}` (default 3125, `test/http/smtp-sink.ts`); global setup refuses to run if that port is already taken.

## Staff invitations

There is still no public registration. An employee with `employees.create` creates an account (status `invited`, no password, no access) and an invitation is emailed.

- Token: 256 random bits (base64url, 43 characters). The database stores only its SHA-256 hash; tokens, hashes and links never appear in audit entries, logs, errors or responses.
- Single use, expires after `INVITATION_TTL_HOURS`. Acceptance consumes the token with one conditional `UPDATE` in the same transaction that creates the credential account and activates the employee, so of two concurrent accepts exactly one succeeds.
- Resending creates a new token and revokes the old one. Cancelling, deactivating, or changing a pending employee's email revokes the open invitation.
- `/invite` reads the token from the fragment, removes it from the address bar, and posts it in a JSON body to `/api/invitations/preview` (shows the name and a **masked** email) and `/api/invitations/accept` (sets the password, which must meet `lib/password-policy.ts`). Acceptance signs nobody in.
- The two endpoints accept only same-origin `application/json` (≤ 4 KiB), require a resolvable client IP behind the trusted proxy (403 `CLIENT_IP_UNAVAILABLE` otherwise), are rate limited per IP in the `rate_limit` table (key prefix `chronexa:`), and answer `no-store`, `no-referrer`. Invalid, expired, used and revoked tokens are indistinguishable.
- `/invite`, `/reset-password`, `/forgot-password` and `/api/invitations/*` send `Referrer-Policy: no-referrer`, `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow` (`next.config.ts`).

## Password reset

Better Auth's standard flow (`lib/auth.ts`), restricted by Chronexa:

- Tokens are Better Auth's own: single use, 60 minutes, stored hashed (`verification.storeIdentifier = "hashed"`).
- A token is stored and an email sent **only for active employees who already have a password**. Invited, inactive, non-employee and unknown addresses get the identical generic response and nothing is stored or sent. The email is sent without awaiting it, so response time does not reveal the outcome.
- The emailed link is `/reset-password#token=…`; the page posts the token to `POST /api/auth/reset-password`.
- New passwords must meet `lib/password-policy.ts` (12–128 characters, upper, lower, digit, special): enforced by a Better Auth `before` hook on `/reset-password` and `/change-password` (400 `PASSWORD_POLICY`), not only in the form.
- A reset deletes every session of that user and is audited (`employee.password_reset`).

## Sessions and cookies

- Session IPs (`session.ip_address`) follow the trusted-proxy rules. Unknown IPs are stored as null in production. In development Better Auth stores the placeholder `127.0.0.1`.
- `advanced.useSecureCookies` is on whenever `BETTER_AUTH_URL` is https. Cookies are then `Secure` and named `__Secure-better-auth.session_token`. Production refuses plain http outside loopback, so every real deployment gets Secure cookies. Tested in `test/auth-config.test.ts` and against the production container.
- Cookies are always `HttpOnly` and `SameSite=Lax`.
- Changing from http to https changes the cookie name, so sessions created over http end. That has no effect today: there is no http deployment.
- The Better Auth 1.5 → 1.7 upgrade keeps the cookie name, the HMAC signature format and the `session` table, so existing local sessions stay valid.
- Public registration is disabled (`disableSignUp`). Account linking is disabled (`account.accountLinking.enabled: false`). Social providers are enabled only when both client ID and secret are configured, and they cannot create users. `trustedProxyHeaders` is off: the origin is never taken from `X-Forwarded-Host`.

## Secret-free build

`pnpm build` and the Docker build need no secret:

- `db/index.ts` creates the pool lazily. During `next build` (`NEXT_PHASE=phase-production-build`) a missing `DATABASE_URL` yields an unconnected placeholder pool instead of an error. No query runs at build time. At runtime a missing `DATABASE_URL` still throws, and the startup check refuses to start in production without it.
- Better Auth logs a "default secret" warning during the build when `BETTER_AUTH_SECRET` is blank. It does not fail the build, and the value is never used: the startup check refuses to start in production without a secret of at least 32 characters.
- The startup check lives in `server/core/startup-check.ts` and is loaded only in the Node.js runtime (`instrumentation.ts` checks `NEXT_RUNTIME`), so the Edge bundle does not reference `process.exit`.
- Verified: `pnpm build` succeeds with `DATABASE_URL`, `BETTER_AUTH_SECRET` and the other secrets blank.

## Container secrets

- No build arguments carry secrets. The image is built without any secret (`next build` needs none), and nothing from `.env` is copied: `.dockerignore` excludes `.env*`, keys, certificates, database dumps and backups, tests and docs.
- Secrets reach the container only at runtime (`env_file` in `docker-compose.yml`, or the platform's secret store).
- The image runs as a non-root user; compose adds `read_only`, `cap_drop: [ALL]` and `no-new-privileges`.
- Verified on the built image: no secret values, no `.env` files and no secret-bearing build arguments in its history; no development tooling in the runtime image.

## Production database accounts

Unchanged by this upgrade, and still required (details in [DATABASE.md](DATABASE.md)):

- `chronexa_owner` owns the schema and runs migrations through `DATABASE_MIGRATION_URL`. It is used only by the deploy step and is never given to the running application.
- `chronexa_app` is the runtime role in `DATABASE_URL`. It holds exactly the grants in `db/provisioning/runtime-privileges.sql`. Neither role is a superuser.
- Migration 0003 adds `rate_limit`. The runtime role gets `SELECT, INSERT, UPDATE, DELETE` on it, and nothing else. Re-run `runtime-privileges.sql` as the owner after `pnpm db:migrate` on every deployment, or the application cannot write rate-limit counters and every sign-in fails.
- The test `production runtime role` (`server/modules/access/tests/db-hardening.test.ts`) applies the file to a temporary role and confirms the `rate_limit` grants and the absence of `TRUNCATE` and `ALTER`.

## Migration 0003

`db/migrations/0003_auth_rate_limit.sql` is additive: it creates the `rate_limit` table (`id` uuid primary key, `key` text unique, `count` integer, `last_request` bigint in epoch milliseconds) and the index `rate_limit_last_request_idx`. It changes no existing table, row or migration; 0000–0002 are untouched. `pnpm db:generate` reports no schema drift.

Better Auth 1.5 → 1.7 needs no other schema change: the `user`, `session`, `account` and `verification` fields are identical.

Applied:

| Database                       | Date       | Result                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chronexa_test`                | 2026-12-15 | Applied on every test run (the test database is recreated).                                                                                                                                                                                                                                                                            |
| Local development (`chronexa`) | 2026-12-15 | Applied with `pnpm db:migrate` after a verified backup (`~/chronexa-backups/`, mode 0600, outside the repository, test-restored into a temporary database with matching row counts). A second `pnpm db:migrate` applied nothing. Users, accounts, sessions, employees, roles, role permissions and audit entries kept the same counts. |
| Production                     | —          | Not deployed. Apply as the owner, then re-run `runtime-privileges.sql`.                                                                                                                                                                                                                                                                |

## Client data (migration 0005)

- **Server-side only.** Every client page, service and Server Action checks the action and the client's record scope. Writes re-load the actor inside the transaction (`lockActor`), lock the client row and check its version, so access revoked or narrowed after a page load is enforced on submit.
- **No existence leaks.** Out-of-scope and missing clients both return not found (404 on pages); contacts are always checked through their client. Duplicate-name warnings list only clients in the user's scope.
- **Protected fields** (`internal_notes`, `contact_details`) are removed on the server before anything is sent to the browser, are not searched or counted for users who cannot read them, and are refused on write without Edit, even when unchanged. Internal-note text never reaches the audit log.
- **Global audit log** shows client entries only for clients the viewer can see with `clients.view`, and masks protected fields there and in the CSV export.
- **Database:** no deletes or truncation of clients, contacts, countries or reference items; immutable client codes; archived clients read-only; one primary contact enforced by an index and a deferred trigger; category-pinned foreign keys for reference data. The runtime role gets no `DELETE`, no `TRUNCATE` and no `setval` on the code sequence.
- **Email on creation:** none, unless the employee enables the client portal.
- **Client portal, staff side (Phase 13.2):** client login is described in "Client portal sign-in" below. The activation email holds the configured portal address and no token or password, and is never built from request headers. Managing access needs Read access to contact details, so hidden emails cannot be tested there; the Portal tab and its activity mask emails like the contacts.

## Project data (migrations 0006 and 0007)

- **Server-side only.** Every project page, service and Server Action checks the action and the project's record scope; writes re-load the actor inside the transaction, lock the client (`FOR SHARE`) and the project (`FOR UPDATE`) and check the version. Out-of-scope and missing projects, links and assignments are all not found (404 on pages).
- **Client privacy.** A project viewer sees the client only with `clients.view` covering it: otherwise no name, code or link in pages, the RSC payload, search, filters, counts, sorting, board cards or audit (project audit entries store only `clientId`, returned only to readers who can see that client, older entries included; review L3). Duplicate-name warnings and filter options list only records in scope.
- **Client access through projects** is computed in SQL on each request and is read-only (no client or contact changes without ownership or All scope). It fails closed without `projects.view` or with the module disabled.
- **Protected fields** (`internal_notes` incl. the cancellation reason, `pricing`) are not selected for users who cannot read them, removed from project activity, the global audit log and CSV (top-level audit properties), and refused on write without Edit. Description and note text never reach the audit log (change markers only).
- **Markdown** (descriptions, notes) is rendered with `react-markdown` without raw HTML (`skipHtml`), with an allow-list of http, https and mailto URLs; images are never loaded (shown as links), so viewing a project cannot call third parties. Links open with `noopener noreferrer`.
- **Links** accept http/https only, without credentials, and are never fetched by the server (no SSRF surface).
- **Employee picker** returns id and name only.
- **Links in audit (review L1):** new link events store only the link id, visibility and change markers; titles and URLs (which may carry tokens, query strings or fragments) are removed on read from older entries in project activity, the global audit list and CSV. Stored entries are not modified (append-only); the old text remains in the database and in backups, readable only with direct database access.
- **Restore (review L2, migrations 0008 and 0010):** restoring an archived project cannot change any other field in the same statement (42501). The development database had recorded 0008 while its file was still the empty placeholder (a different hash), so the guard was missing there although the migration showed as applied. Migration 0010 creates it again, idempotently. Until 0010 is applied, that database accepts a restore that also changes other fields, through direct SQL only; the service restores only. **0010 is not yet applied.** Lesson: a migration counts as applied only when its recorded hash matches the file and its objects exist. The check is in DATABASE.md.
- **New work for a client (review M1):** creating or duplicating projects into a client needs ownership of the client or `clients.view` at All, checked inside the transaction with the client row locked; assignment-derived client access stays read-only and ends with the assignment.
- **Duplication** copies nothing by default; sensitive options need read and write permission; cross-client copies of client-specific content need confirmation; the copy's audit entry does not reveal the source.
- **Database:** no deletes or truncation (except Zoho application associations), immutable code and client, archived records read-only, status history append-only and written only by a SECURITY DEFINER trigger with a fixed `search_path`, concurrency-safe invariants (see DATABASE.md). The runtime role has no `INSERT` on the history, no `setval` and no `DELETE` beyond the association table.
- **Attachments are not implemented** (deferred): no upload endpoints or storage exist.

New dependencies (2026-12-16, user-installed): `react-markdown` 10.1.0 and `remark-gfm` 4.0.1, both MIT, exact pins. No other dependency changed (the lockfile only adds their transitive packages).

`pnpm audit --prod` (user, 2026-12-16): the known esbuild advisory plus a **new** moderate advisory, GHSA-rfgr-cjwv-66j6, in `semver` (vulnerable `>=6.0.0 <6.3.2`, installed 6.3.1). It is new in the advisory database, not caused by this branch: `semver@6.3.1` was already in `main`'s lockfile and the branch's lockfile diff only adds packages. Paths: `next > styled-jsx > @babel/core` (an optional peer that pnpm links because ESLint tooling installs Babel), `@babel/helper-compilation-targets`, and ESLint plugins. **Correction:** an earlier note here assumed Babel, and so semver 6, would not be in the standalone production output. The user checked the standalone build: it contains both `semver@7.8.6` and the vulnerable `semver@6.3.1`, so the vulnerable version does ship. `semver@7.8.6` (sharp, typescript-eslint) is not affected. Remediation (approved by the user, 2026-12-16): the same-major override `semver@6: ^6.3.2` in `pnpm-workspace.yaml` (see the overrides table). Verified by the user after `pnpm install`: the standalone output contains `semver` 6.3.2 and 7.8.6 only (6.3.1 is gone), and `pnpm audit --prod` reports only the known esbuild advisory. The lockfile change for the override is limited to `semver@6.3.1` → `6.3.2` (resolution and dependents) and the new `overrides` entry.

### Project Management verification (user, 2026-12-16)

| Check                                     | Result                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| `pnpm install` (with the semver override) | Pass                                                                           |
| `pnpm lint`                               | 0 errors, 0 warnings                                                           |
| `pnpm typecheck`                          | Pass                                                                           |
| `pnpm test`                               | 587 / 587 passed (43 files)                                                    |
| `pnpm test:http`                          | 165 / 165 passed (5 files)                                                     |
| `pnpm build`                              | Pass                                                                           |
| `pnpm audit --prod`                       | Only the known moderate esbuild advisory (GHSA-67mh-4wv8-2f99, accepted below) |
| Standalone output                         | `semver` 6.3.2 and 7.8.6; no vulnerable version                                |
| Manual browser checks                     | 7 / 7 passed                                                                   |
| Migrations 0006 and 0007                  | Applied to the development database; hashes match the files                    |

Final read-only review (2026-12-16): no critical or high findings; one medium and several low findings, awaiting the user's decisions (PROGRESS.md).

## Task data (migrations 0009 and 0011, T2–T14)

- **Access is decided before streaming.** The Tasks segment layout calls `requirePagePermission("tasks.view")` and the segment has no `loading.tsx`: a Suspense boundary above the pages would send a 200 response before their redirects and not-found ran (found by the HTTP tests on 2026-12-18; no data was rendered, the pages threw before loading any, but the status and the streamed redirect were wrong). Do not add `loading.tsx` or a page-level Suspense boundary above an authorization or not-found check in any protected segment.
- **Server-side only.** Every task page, service and Server Action checks the action and the task scope, which always includes the `projects.view` scope; missing and out-of-scope tasks, milestones, dependencies and comments are the same not-found (404 on pages). Writes re-load the actor and module settings inside the transaction and lock in the documented order (DATABASE.md); reads use the actor loaded for the request.
- **Never trusted from the client:** ids (every id is re-read inside the scope under lock), counts (the project cancellation and subtask cascades need the counts the user confirmed and refuse stale ones), permissions (the UI hides actions with `useCan`/`allowed` only for convenience) and option lists (dependency, owner, assignee and milestone choices are re-checked).
- **Client privacy.** Task lists, boards, detail pages, the project Tasks tab and the dashboard name a client only when `clients.view` covers it; search over client names applies only to visible clients.
- **No hidden counts.** Progress, overdue, due-soon and workload numbers count only visible tasks; completion and cancellation refusals give the visible number of open subtasks and a hidden yes/no flag (hidden subtasks still block); dependencies on hidden tasks are flagged ("tasks you cannot see") without names or counts.
- **Audit privacy.** Description and comment text never reach the audit log (change markers only; `description` and `body` are also dropped on read). Project, client, other task and milestone ids in task audit payloads are returned only to readers who can see them, in the Activity tabs, the global audit log and its CSV. Names only, never e-mail addresses.
- **Project completion and cancellation** (2026-12-18) never disclose unfinished tasks or milestones the actor cannot see: exact counts only for actors who see all of them, otherwise generic messages. The cancellation confirmation for everyone is an opaque token (`server/core/confirmation-token.ts`): HMAC-SHA256 with a key derived by HKDF from `BETTER_AUTH_SECRET` (purpose-separated; fails closed without a 32-character secret), bound to the actor, project, project version, target status and a fingerprint of the affected records, with the issue time and a random nonce (tokens are all different and carry no count or id), valid 15 minutes, verified in constant time under the cancellation's own locks. Changed, expired, altered, borrowed (other actor or project) and replayed-after-change tokens are all refused the same way with a fresh confirmation. Exact counts are accepted as a confirmation only from actors who could see them, checked again at confirmation. The project audit entry records `cancelledOpenWork: true`, not counts. Never log or audit a token.
- **Confirmation token review (2026-12-18, source review; NOT RUN):** the token carries only a version tag, the issue time, a random nonce and the MAC — no count, id or fingerprint; the generic messages carry no number. The MAC covers purpose, actor, project, project version, target status and the fingerprint of the affected task and milestone ids, so a token cannot be used by another actor, for another project, another target status or another operation (purpose-separated key and MAC input). Expired (15 minutes, 1 minute skew), future-dated, malformed and altered tokens are refused (constant-time comparison). Permissions are checked again under the cancellation's locks before the token is verified, and the fingerprint is recomputed there, so changed unfinished work needs a fresh confirmation. Nothing logs a token or the secret: `runAction` logs only unexpected non-application errors' messages, and token refusals are application errors returned to the requesting user only (the fresh token travels in that user's response, never in audit or logs). Tests use a synthetic secret (`test/setup.ts` sets a test-only value when none of 32 characters is configured; `confirmation-token.test.ts` sets and restores its own). Limits: a token is not single-use — within 15 minutes it can be sent again only for the identical state by the same actor, which changes nothing new; rotating `BETTER_AUTH_SECRET` invalidates outstanding tokens.
- **Confirmation token encoding (2026-12-19; tests passed, run by the user):** only the exact issued text verifies. Other Base64URL texts that decode to the same signature bytes, characters a lenient decoder skips, and a time with leading zeros are refused. Before, such a variant passed only for the same actor, operation, state and time as the original, so it gave no extra access.
- **Task completion guard (migration 0012):** completion is refused in the database while any descendant at any depth is open or on hold, for every caller including direct SQL by the runtime role; completing in SERIALIZABLE is refused as well (READ COMMITTED only). Not SECURITY DEFINER; no privilege change. Owner and superuser limits below still apply.
- **Comments** are internal, Markdown rendered without raw HTML (as for projects), never deleted; removed text is never returned (it stays in the database for history, readable only with direct database access). The 15-minute edit window is enforced by the database clock.
- **Bulk operations** are capped at 100 tasks, all or nothing, with per-task authorisation under lock, a deadlock-free lock order and the selected version of every task checked under lock (stale selections are refused whole).
- **Deferred (not implemented):** notifications and reminders, task prices, recurrence, templates, attachments, calendar and Gantt, task duplication, task data exports. The only CSV is the existing audit-log export.

## Time data (migration 0013, Timesheets Batches 1 and 2)

Backend (Batch 1) verified by the user; pages and integrations (Batch 2) written, tests NOT RUN. Migration 0013 is treated as applied (user, 2026-12-18) and is not modified.

- **Server-side only.** Every service and Server Action checks the action and the entry scope, which always includes the `projects.view` scope (plus the employee's own entries for reading). Writes re-load the actor inside the transaction and lock in the documented order (DATABASE.md); every id is re-read in scope under lock; missing and out-of-scope entries, projects and tasks are the same not-found.
- **Historical own entries** are read-only and carry no hidden references: the project, task and client of a hidden record are returned as `null` with restricted flags; replacement and replaced entry ids only when the viewer can see that entry. Filters by a hidden project or task are refused as not found, so ids cannot be probed.
- **Field privacy.** Billing values, proposed and approved hours and estimates are never selected for a viewer without the group's Read: not in lists, detail, totals, reports, dashboard figures, the Finance interface, filters (refused with FIELD_FORBIDDEN), activity, the global audit log or CSV. Billing refusals ("split locked", ranges) never contain minutes.
- **No hidden counts.** Warnings (duplicate, overlap, daily total) consider only entries in the viewer's scope and return codes only; reports put time on hidden projects and tasks into one restricted amount without names; totals that may not cover a whole project are marked partial.
- **Idempotency** never leaks: an earlier result is returned only to its creator, for the same input hash, while the entry is still visible; otherwise a generic conflict without the entry id.
- **Audit privacy.** Notes, override reasons and void reasons are never written to the audit log (change markers only) and are dropped on read; minutes are top-level keys so field masking applies; project, client, task and linked entry ids are returned only to readers who can see them.
- **Database last line of defence** (after 0013 is applied): no delete or truncate, immutable identity, voided entries frozen, archived parents read-only, eligibility and future dates re-checked, session consistency at commit, READ COMMITTED only, runtime role without DELETE. Owner and superuser limits (DATABASE.md "Limits") still apply.
- **Finance interface** (`timeQuantitiesForFinance`): minutes only, never money; needs `view_reports` and `view` at All; billable and non-billable minutes are `null` without billing Read (changed 2026-12-19 for Finance); visible projects only (no own-entry exception); keyset paging capped at 500 rows; reads inside the caller's transaction when one is passed.
- **Pages (Batch 2, TS6–TS7; tests NOT RUN).** The `timesheets` segment authorises in its layout before streaming (no `loading.tsx` anywhere under `app/`, kept by a test); Server Components never call client-module exports (kept by `test/server-client-boundary.test.ts`). Browser payloads carry only what the services returned for the viewer: rows are copied into plain objects (`features/timesheets/lib/rows.ts`) without hidden ids; a hidden task in the edit form is a placeholder, never its id. URL filter ids are applied only when `timeFilterLabels` confirms the viewer could pick them; others are dropped without a message, so typed ids reveal nothing. Pickers return pages of 20 with `hasMore` and no totals. Differences between actual and planned are shown only when both figures are complete, and hidden-task time is one unnamed amount. The client filter matches visible projects only. `test/http/timesheets.test.ts` checks HTML and RSC payloads for hidden clients, projects, notes and billing figures, including through URL filters, refusals before streaming, module switches and revocation.
- **Deferred:** exports.

## Verification results (2026-12-15)

| Check                                                                  | Result                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`, `pnpm typecheck`, `pnpm build`, `git diff --check`        | Pass                                                                                                                                                                                                                                                                                                                             |
| `pnpm test` (unit and integration, `chronexa_test`)                    | 290 / 290. The original suite was 235: 212 unchanged; the 23 `request-ip` cases were rewritten for `TRUSTED_PROXY_IPS` (now 32); 46 new (`trusted-proxy`, `auth-config`)                                                                                                                                                         |
| `pnpm test:http` (production build on a local port, `chronexa_test`)   | 101 / 101: the original 87 unchanged plus 14 new in `test/http/auth-hardening.test.ts`                                                                                                                                                                                                                                           |
| `pnpm audit` / `pnpm audit --prod`                                     | 1 moderate each (the esbuild advisory above)                                                                                                                                                                                                                                                                                     |
| Headless Chrome against the test server                                | 40 / 40: sign-in and logout, header, sidebar collapse and expand, mobile sidebar, font and colour settings, navigation; no console errors or hydration warnings                                                                                                                                                                  |
| Docker image (classic builder, see limitations)                        | No secrets, `.env` files or secret build arguments; no development tooling; refuses unsafe configuration; Secure cookies, 403 without a proxy header, rate limit survives a container restart, sign-up rejected                                                                                                                  |
| Local development (`pnpm dev`, dev database, headless Chrome and HTTP) | Super Admin sign-in through the form, dashboard, roles list, role detail, new-role form (not submitted), employees, audit log, logout; sign-up rejected (400); 401 × 5 then 429, also for the correct password and with spoofed headers; counter stored in `rate_limit`; sign-in works again after the window; no console errors |

What the tests cover for authentication: rate limiting persists across a new auth instance, a second server process and a container restart; spoofed `X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP` and internal headers do not change the bucket; a request without a resolvable IP behind a proxy gets 403; session IPs come from the trusted chain; Super Admin protection, RBAC and the audit log behave as before (all original tests unchanged).

## Client portal project data

Phase 13.4, reviewed in Phase 13.5 (2026-12-21). The final test run is pending ([PROGRESS.md](PROGRESS.md)).

- **One place.** Clients read projects only through `server/modules/portal/query-service.ts`. Each call takes the raw session cookie and checks by itself, in one read-only snapshot with the data: session, module, client portal, archive, access, the project's client and visibility, and the visibility of every task and milestone. Company and project ids from the URL are only compared, never trusted.
- **Task pages (13.4.1).** `getPortalTask` makes the same checks, then looks the task up only among the visible tasks of that project. An internal task, a task of another project or company and an unknown id are all 404, and with the Tasks module off every task is. Above the task only visible tasks are named, up to the first internal one; nothing tells that one is there.
- **Refusals look alike.** An internal project, another company's project, a task or milestone id and an unknown id are all 404. Without a portal session, also with a staff session, the answer is the portal login.
- **Named columns only.** No whole row is read. Descriptions, internal notes, cancellation reasons, status names, employees and codes are not selected at all, so they cannot reach HTML or the data sent to the browser (checked by tests on both). Screens import types and fixed labels, never a staff service.
- **Hidden records leave no trace.** Totals and pages count visible projects only; an internal parent or milestone is absent, not marked.
- **Billable time** comes from `server/modules/timesheets/portal-hours.ts`: sums per project and per visible task, without entries, employees, notes or dates. Clients are not employees, so it checks no staff permission and must be called only by the portal queries. Billing Read for staff is unchanged.
- **Client notes** use the same Markdown renderer as staff pages: no raw HTML, no images loaded, http, https and mailto links only.
- **Client notes of tasks (13.4.2)** are selected only together with a visible task and use the same renderer; markup in them is never output as HTML. Staff write them with `tasks.manage_client_notes`, checked again under lock; bulk changes ignore the field. The audit log (`task.client_notes_changed`) holds that notes exist and changed, never the text, and the redaction drops the text if an entry ever carried it. Clients have no endpoint or action to change anything.
- **Payload size.** A page carries at most 1,000 tasks and the first 1,000 characters of each task's client notes; only the page of a task carries its notes in full. Page numbers come from visible tasks only and reveal nothing about internal ones; every page checks session, company, project and tasks again like any other request.
- **Known inference (accepted by the owner):** the project total holds all billable time, so total minus the visible tasks shows how much other billable time there is. By reloading, a client can also see when it grows. It never shows what the work is, who did it or that a given task exists.

## Client portal sign-in

Phase 13.3.

- **Separate from staff.** Own identities, tokens, sessions and cookie; no Better Auth user, account or session, no role and no permission. One email may belong to both worlds: nothing joins them, both sessions can exist in one browser, and each signs out alone.
- **Login link.** 256 random bits, stored only as SHA-256, 60 minutes, single use, one open link per person (a new one cancels the previous, also an expired unused one). The link is built from `BETTER_AUTH_URL`, never from request headers, and carries the token in the fragment (`/portal/verify#token=…`), which never reaches a server. The page removes it from the address bar and keeps it in memory only. Opening the page changes nothing; only the button's `POST` uses the link, so mail scanners cannot.
- **Using a link** is one transaction: locks, eligibility, token, session, login time, audit. Any failure rolls all of it back. The cookie is set after the commit. If the email could not be sent, only that link is cancelled.
- **Session.** A separate 256-bit token, stored only as SHA-256, absolute 60 minutes, never extended. Session, module switch, client and access are read from the database on every request and cached only within it.
- **Cookie.** `chronexa_portal_session`; over https `Secure` and named `__Secure-chronexa_portal_session`, following `BETTER_AUTH_URL` like the staff cookie. `HttpOnly`, `SameSite=Lax`, host-only, `Path=/portal`, 60 minutes.
- **Nothing is revealed.** The login endpoint gives the same answer for every address and does the lookup and the email after the response, so timing shows nothing either. Every unusable link gets one message. Another company and a company that does not exist are both 404.
- **Requests.** All three endpoints accept `POST` with this site's `Origin` only; `login` and `verify` also need a JSON body. Redirect targets are chosen by the server. All of `/portal` is sent with `no-store`, `no-referrer`, `noindex`, `nosniff` and a policy that forbids framing.
- **Revocation.** Disabling a client's portal, archiving, deactivating, removing and the staff "Sign out" end every session and unused link of the people concerned in the same transaction; a failed revocation rolls the change back. Sessions belong to a person, so this also signs them out of other companies, where their access stays. Switching the module (or one it needs) off ends everyone's. Each login locks the same rows, so it cannot slip past.
- **Audit.** `portal.login` and `portal.logout` (actor type `portal`), `portal.login_link_issued` and `portal.login_email_failed` (`system`), `client.portal_sessions_revoked` (the employee). Switching the module off records the numbers in `module.disabled`. No token, hash, link or cookie, and no email in the `portal.*` entries. Refused anonymous requests are not audited.

| Limit (PostgreSQL, `portal_rate_limit`) | Value                                       | When exceeded                         |
| --------------------------------------- | ------------------------------------------- | ------------------------------------- |
| Login links per email address           | 3 per 15 minutes and 5 per hour             | Same answer, no email, old link stays |
| Login requests per client IP            | 20 per 15 minutes                           | 429                                   |
| Link uses per client IP                 | 10 per 15 minutes, valid or not             | 429                                   |
| Activation emails (staff)               | 5 per hour per access record, counted apart | Message to the employee               |

Unknown addresses are counted too. Emails and IPs are stored only as an HMAC whose key is derived from `BETTER_AUTH_SECRET` with its own label (HKDF), so rotating that secret also resets the portal counters. IPs follow the trusted-proxy rules; an IPv6 address counts as its /64 network.

Known limits:

- Anyone who knows an address can request links for it, which cancels that person's unused link and can use up their hourly number. The IP limit slows this down.
- People behind one office address share its IP limits (10 link uses per 15 minutes).
- A crash right after the response loses that login email; the person asks for another. Containers need a stop period longer than the SMTP timeouts (`stop_grace_period: 45s` in `docker-compose.yml`).
- Staff and clients share one origin, so a script flaw on one side could act on the other. A separate subdomain would remove this if clients are ever allowed to write content.
- There is no strict `script-src` policy: the theme and font scripts are inline.
- The 5 activation emails per hour count resends only. Removing and adding the same address again also sends one; that needs `portal.manage_access` and each step is audited.
- An endpoint checks its 4 KiB body limit after the body has arrived. Next.js passes on at most 10 MB, and the IP limit counts first. Set a small body limit for `/portal/api/` at the reverse proxy.
- An unexpected database failure on a page is logged by Next.js with the values of the query. In the portal queries these are record ids and the hash of the session token, never the token or an email address. Server Actions and the portal endpoints log no values.

## Accepted limitations

- **Per-IP limits only.** All employees behind one office NAT share an IP. Five failed sign-ins in a minute from that IP block sign-in from it for up to 60 s. There is no per-account lockout yet; plan it with 2FA.
- **Unknown auth paths create counter rows** (`<ip>|<path>`). Pruning bounds this to about one minute of traffic. Configure request limits at the reverse proxy as well.
- **The client IP depends on proxy configuration.** A proxy that appends instead of replacing, or an app port reachable directly, lets clients choose their IP. See the requirements above.
- **Local direct mode** puts all local requests in one rate-limit bucket. That is expected on a single developer machine.
- **Docker Buildx was not available.** This host has no buildx plugin, so the image was built with the classic builder from a scratch copy of the `Dockerfile` with its single BuildKit cache line (`RUN --mount=type=cache…`) removed. Everything else was identical. The committed `Dockerfile` keeps the cache mount and has not itself been built here. Pending: install Buildx and verify the exact committed `Dockerfile`.
- **Existing pre-upgrade browser sessions were not exercised directly** (the browser extension was not connected). The cookie name, signature format and `session` table are unchanged, both existing development sessions are still in the database, and fresh sessions were verified end to end. Open the app in a browser that was already signed in to confirm.
- **Pre-existing UI bug (not security):** with the theme on "system", the Appearance settings form fails validation ("Please select a theme"). Recorded as pending.
- **Better Auth's `GET /api/auth/reset-password/:token` callback still exists.** Chronexa never sends links to it (its emails use the fragment link), but if someone opens it the token travels in a URL and is redirected with `?token=` to a same-origin callback. Consider blocking that path in the auth route handler.
- **Invitation and reset limits are per IP** (plus 5 invitation emails per employee per hour). There is no per-account lockout yet.
- **An unaccepted invitation cannot be extended**; it must be resent (new token). By design.
- `next start` warns that it is not the intended runner for `output: "standalone"`. The image uses `node server.js`, and the tests use `next start` against the same build.

## Finance data (migration 0014)

Implementation and automated verification complete on 2026-12-19, run by the user ([PROGRESS.md](PROGRESS.md)). Manual browser testing and verification with the actual runtime role are not confirmed. Production is not deployed: follow [DATABASE.md](DATABASE.md), "Deploying migrations 0014 and 0015".

- **Disabled by default; no automatic grants.** Every service checks the action, the project scope (always inside `projects.view`) and the field groups; Server Actions are thin adapters.
- **Money is never a float.** BigInt decimals in TypeScript (`lib/money.ts`), PostgreSQL `numeric` in the database, one rounding (half away from zero) at documented points; overflow refused by checks (`amount × rate < 1e15`).
- **No inference.** Missing and out-of-scope records are the same not-found; duplicate-reference warnings look only inside the actor's scope; overpayment warnings only when the actor can see the amount due; hidden task ids are never returned (restricted flag); refusals ("exceeds what can still be refunded") never contain amounts; lists return `hasMore`, no totals. Without Projects pricing Read, a refused payment does not name the pricing model; price refusals and missing-amount messages never name the model or contract currency; Projects' pricing refusal does not say that financial records exist; a fee preview refuses a hidden task. Known remainder: the refusal of a payment itself shows that the project takes none.
- **Audit privacy.** Notes, exemption reasons and void reasons are never written to the audit log (markers only) and are omitted on read; amounts are top-level keys masked by field groups; project, client, task and linked record ids only for readers who can see them.
- **Database last line of defence** (after 0014 is applied): no delete or truncate; records immutable except one final void; replacements from the same transaction only; refund limits checked at commit; archived client or project read-only (except cost snapshots, next point); READ COMMITTED only; Projects pricing guarded once financial records exist; runtime role without DELETE.
- **Archived cost snapshots are protected by the service only.** 0014 does not check archiving on `time_entry_cost`. `cost-service.ts` is the only writer: synchronisation and recalculation lock the client and the project and skip archived ones, and archiving waits for those locks. Other code or direct SQL with the runtime role could still add or supersede a snapshot of an archived project, but only with the cost that matches its time entry and an active salary period, and it could not change a payment. Accepted for now; a database guard is needed before anything else (an import, a background job) writes costs.
- **Salaries (Batch 2).** Every salary function needs the Salary group and the whole employee directory. Refusals carry no value. Salary audit payloads, the employee included, are masked without Salary Read; reasons are never written to the audit log.
- **Derived costs (Batch 2).** Costs per employee need Salary Read. Profit, margins and net after fees are withheld when one of their inputs is restricted, so none of them can be calculated back from the others (fees are the exception, next point). Report rows are ordered by name, code or period, never by an amount; filters on balances need the fields they reveal. Time and payments of hidden tasks are one unnamed amount, not told apart from time without a task.
- **Fees can reveal revenue.** A fee amount and its rule's percentage, both in Fees Read, give the payment amount even without Revenue Read. Grant the two groups together ([PERMISSIONS.md](PERMISSIONS.md), "Finance").
- **Accepted inference (D26).** A cost reader without Salary Read can still work out an hourly cost where one developer's time is the only time: one project, one task or a narrow date range. Grant Costs Read accordingly.
- **Known limit.** Salary, synchronisation and recalculation events have no record scope in the global audit log: a holder of `audit.view` sees that they happened, with values masked.
- **Pages (Batch 3).** Access is decided on the server before anything is rendered or streamed; hidden buttons are a convenience, every service checks again. The browser receives only masked values: a restricted property is absent from HTML and RSC payloads. Project, client and employee ids in the address are resolved inside the viewer's scope, otherwise ignored or answered as not found. The task page reads the project's task report on the server and sends only its own row. Partial scopes are labelled as not being company totals.
- **Cost synchronisation audit (Batch 3).** One event per page that added snapshots: who, project or range, and counts (costs group). No salary or cost value.
- **Deferred:** exports (FN9), which will need their own access review.

## Tag data (migration 0015)

Batches 1 and 2 completed on 2026-12-19; automated verification and manual browser testing passed, run by the user ([PROGRESS.md](PROGRESS.md)). Migration 0015 is applied to the development database, which has a single owner role. Verification with the actual runtime role (`chronexa_app`) is not confirmed and is required before production. `pnpm audit` (user, 2026-12-19): only the known moderate esbuild advisory, GHSA-67mh-4wv8-2f99; its assessment above is unchanged.

- **Disabled by default; no automatic grants.** Every service checks the action, the record scope (inside `projects.view`, and `tasks.view` for task-linked tags) and the field groups, again under locks for writes. Missing and out-of-scope records are the same not-found.
- **Accepted disclosure: the company-wide duplicate.** One Tagged record per customer and application means a refusal tells the user that such a record exists somewhere. It never says where, for whom or how much. Likewise, "already has a pending tag" can refer to a tag linked to a task the user cannot see. Testing an address needs Customer Edit and a permission to create, edit or change the status of tags, and successful attempts leave audited records.
- **Duplicate warnings** look only at tags the user can see. That two projects share a client is mentioned only to who can see the client. The confirmation token carries nothing about the records.
- **Own commissions** (`view_own_commissions`): the employee is always the signed-in one. For a project they cannot see, a row has no project, application, customer, task, rate, colleague or number of developers, and no record id.
- **Accepted inference: equal shares.** Someone who can read Developers and any one share or commission amount can work out the others, because the split is equal. A developer who knows how many colleagues shared a commission can work out its total from their own share. Consecutive correction rows show how their share changed.
- **Audit privacy.** Notes and reasons are never written to the audit log (markers only). Customer, developers and amounts are masked by field group; project, client and task ids only for readers who can see them. Shares are not written at all. Rate events have no record scope: a holder of `audit.view` sees that a rate changed, with the amount masked.
- **Database last line of defence** (after 0015 is applied): see [DATABASE.md](DATABASE.md), "Tags and commissions".
- **Self-dealing.** Status changes can earn the user a commission. This is not blocked; grant `change_status` only to trusted managers. Every change is audited.
- **Pages (Batch 2).** Access is decided before anything is rendered or streamed: signed out → sign-in, refused or disabled → `/forbidden`, missing or out of scope → 404. The browser receives only masked values. There is deliberately no Server Action for lists, details, reports or own commissions. Ids in the address are applied only when the viewer can see the record, otherwise ignored.
- **Revocation.** Permissions are read again on every request, so a revoked permission stops pages and Server Actions in an open session. HTTP test added after the branch review (NOT RUN).
- **Own commissions in the browser.** Rows have no record id. The recorded time is not sent. The dashboard card gets totals only.
- **Partial reports** say that they are not company figures and show no total.
- **Accepted: customer search in the address.** The customer filter is kept in the URL, like every other filter, so the typed text is in the browser history and can be in server access logs. It needs Customer Read.
