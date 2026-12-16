# Database roles and protections

How the Chronexa database must be set up for production or staging, and what the database does and does not enforce. For local development nothing here is required. One role owns everything there, and that is acceptable only on a developer machine.

## Two roles

| Role             | Used by                                                        | Can do                                                                                                                | Cannot do                                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chronexa_owner` | Migrations only (`pnpm db:migrate`), run by the deploy process | Owns the schema and every table; creates and alters tables, functions and triggers                                    | Should not be a superuser                                                                                                                                                                   |
| `chronexa_app`   | The running application (`DATABASE_URL`)                       | Exactly the table privileges in [`db/provisioning/runtime-privileges.sql`](../db/provisioning/runtime-privileges.sql) | Own tables, alter them, disable triggers, change `session_replication_role`, truncate, update or delete audit entries, delete roles or employees, create tables, read the migration history |

Neither role may be a PostgreSQL superuser. The application never connects as the owner.

## Environment variables

| Variable                 | Value in production                                                                                 | Locally                             |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `DATABASE_URL`           | Connection string for `chronexa_app`                                                                | The single local role               |
| `DATABASE_MIGRATION_URL` | Connection string for `chronexa_owner`. Read only by `drizzle.config.ts`, so only migrations use it | Leave unset; `DATABASE_URL` is used |
| `TRUSTED_PROXY_IPS`      | Addresses or CIDR ranges of the trusted reverse proxies; see [SECURITY.md](SECURITY.md)             | Leave unset                         |

Keep both connection strings in the deployment's secret store, not in the repository. The migration URL should be available only to the deploy step, not to the running application.

## One-time setup

Run these as a database administrator. Choose the passwords in your secret manager; do not paste them into shell history or files that are kept. These commands are documentation only and are never run by the application or by tests.

```sql
-- As the cluster administrator:
CREATE ROLE chronexa_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE chronexa_app   LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
\password chronexa_owner
\password chronexa_app

CREATE DATABASE chronexa OWNER chronexa_owner;
REVOKE ALL ON DATABASE chronexa FROM PUBLIC;
GRANT CONNECT ON DATABASE chronexa TO chronexa_owner, chronexa_app;

\connect chronexa
ALTER SCHEMA public OWNER TO chronexa_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

The migrations need no superuser rights. They create no extensions; `gen_random_uuid()` is built into PostgreSQL 13 and later.

## Every deployment

1. Run the migrations as the owner, with `DATABASE_MIGRATION_URL` set: `pnpm db:migrate`.
2. Apply the runtime privileges as the owner:
   `psql "$DATABASE_MIGRATION_URL" -v ON_ERROR_STOP=1 -f db/provisioning/runtime-privileges.sql`.
   The file is idempotent. It revokes everything from `chronexa_app`, then grants only what the application uses.
3. Start the application with `DATABASE_URL` pointing at `chronexa_app`.

A new module's tables get no runtime access until they are added to `runtime-privileges.sql`, so a missing grant fails closed. When adding a table, grant only the operations its services perform. Append-only tables get `SELECT, INSERT` only.

## Checking a server

Both queries must return no rows:

```sql
-- The runtime role must not be a superuser.
SELECT rolname FROM pg_roles WHERE rolname = 'chronexa_app' AND rolsuper;
-- The runtime role must not own anything in the schema.
SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'chronexa_app';
```

The automated test `production runtime role` in [`db-hardening.test.ts`](../server/modules/access/tests/db-hardening.test.ts) applies `runtime-privileges.sql` to a temporary role inside a transaction that is rolled back. It confirms that the role can do what the application needs, and cannot do any of the following:

- update, delete or truncate audit entries;
- truncate the access tables;
- delete roles or employees;
- disable triggers or switch to replica mode;
- create tables or read the migration history.

## What the database enforces

These rules hold for every connection that is not a superuser and does not own the tables. In production that includes the application role.

| Rule                                                                                                                                                     | Mechanism                                                                                                           | Migration                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Audit entries cannot be updated or deleted                                                                                                               | Row trigger `audit_log_append_only`; also no `UPDATE`/`DELETE` privilege for `chronexa_app`                         | 0001                     |
| `audit_log`, `employee`, `role` and `role_permission` cannot be truncated                                                                                | Statement triggers `*_no_truncate`; also no `TRUNCATE` privilege                                                    | 0002                     |
| The Super Admin role cannot be changed, deleted or given grants, and no other role can become protected                                                  | `role_guard`, `role_permission_guard`, unique partial index                                                         | 0001                     |
| Only the protected account can hold Super Admin; it cannot be reassigned, deactivated or deleted; there is only one                                      | `employee_guard`, unique partial index, foreign key from `employee` to `user`                                       | 0001                     |
| Inactive or archived roles cannot be assigned, even when a deactivation or archive happens at the same moment                                            | `employee_guard` locks the role row (`FOR SHARE`) before checking it                                                | 0001, lock added in 0002 |
| Roles with employees cannot be deactivated or archived                                                                                                   | `role_guard`                                                                                                        | 0001                     |
| Roles are not deleted by the application                                                                                                                 | No `DELETE` privilege on `role` for `chronexa_app`                                                                  | runtime privileges       |
| Invitation tokens cannot be re-keyed, re-targeted, extended, reopened or deleted; only closing (consumed or revoked) and delivery bookkeeping may change | Row trigger `employee_invitation_guard`; statement trigger `employee_invitation_no_truncate`; no `DELETE` privilege | 0004                     |
| At most one open invitation per employee; a token hash is unique and is 64 hex characters                                                                | Partial unique index `employee_invitation_open_uq`; unique constraint and `employee_invitation_hash_format_ck`      | 0004                     |
| An invitation is consumed or revoked, never both, and expires after it was created                                                                       | `employee_invitation_closed_once_ck`, `employee_invitation_expiry_ck`                                               | 0004                     |
| An employee is inactive exactly when `deactivated_at` is set; `version` ≥ 1                                                                              | `employee_deactivated_ck`, `employee_version_ck`                                                                    | 0004                     |
| Employee codes are unique ignoring case; codes, phones, titles and departments are well formed                                                           | `employee_code_lower_uq`; `employee_code_format_ck`, `employee_phone_format_ck`, `*_not_blank_ck`                   | 0004                     |
| Clients, contacts, countries and reference items cannot be deleted or truncated                                                                          | Guard triggers (42501), `*_no_truncate` statement triggers; no `DELETE`/`TRUNCATE` privilege                        | 0005                     |
| Client `id`, `code` and `created_at` never change; an archived client is read-only until an update clears `archived_at`                                  | `client_guard`                                                                                                      | 0005                     |
| Client codes `CL-00001`… come from `client_code_seq`, never reused, widening past `CL-99999` (`CL-100000`)                                               | `chronexa_next_client_code()` default; unique `code`; `client_code_format_ck`                                       | 0005                     |
| Contacts never move between clients and cannot change while their client is archived                                                                     | `client_contact_guard` (locks the client `FOR SHARE`)                                                               | 0005                     |
| At most one primary contact per client; a primary contact is active; a client with active contacts has exactly one primary at commit                     | Partial unique index `client_contact_primary_uq`; check; deferred constraint trigger `client_contact_primary_check` | 0005                     |
| No duplicate contact email within a client (inactive included); no duplicate phone-only contact (same name and digits)                                   | `client_contact_email_uq`, `client_contact_phone_only_uq`                                                           | 0005                     |
| A client's marketplace / preferred channel is a reference item of that category                                                                          | Composite foreign keys to `reference_item (id, category)` with constant category columns (check)                    | 0005                     |
| Country codes are ISO alpha-2, unique and never change; referenced countries cannot be removed                                                           | Primary key, `country_code_format_ck`, `country_guard`, `ON DELETE RESTRICT`                                        | 0005                     |

## Authentication rate-limit table

`rate_limit` (migration 0003, additive) holds Better Auth's sign-in rate-limit counters: one row per client IP and auth endpoint (`key` = `<ip>|<path>`), with `count` and `last_request` in epoch milliseconds. It holds no user or e-mail data and is not audited. Better Auth deletes rows older than the longest rate-limit window whenever a window restarts, using the `rate_limit_last_request_idx` index; stale rows can also be deleted by hand at any time (query in [SECURITY.md](SECURITY.md)).

`chronexa_app` has `SELECT, INSERT, UPDATE, DELETE` on `rate_limit` and no `TRUNCATE` or `ALTER`. Re-run `runtime-privileges.sql` after migrating, or sign-in fails because the counters cannot be written. The `production runtime role` test checks these grants.

## Employee management (migration 0004)

`db/migrations/0004_employee_management.sql` is additive:

- adds the enum value `invited` to `employee_status` (not used inside the migration, which PostgreSQL forbids for a value added in the same transaction);
- adds optional profile columns to `employee` (`job_title`, `department`, `phone`, `employee_code`, `start_date`), `deactivated_at` / `deactivated_by`, and `version` (optimistic locking, default 1);
- back-fills `deactivated_at = updated_at` for existing inactive employees before adding `employee_deactivated_ck`;
- creates `employee_invitation` (token stored only as a SHA-256 hex hash) with the guard triggers above.

`chronexa_app` gets `SELECT, INSERT, UPDATE` on `employee_invitation` (no `DELETE`, `TRUNCATE` or `ALTER`). Re-run `runtime-privileges.sql` after migrating, or creating employees fails.

Status: applied to `chronexa_test` (recreated on every test run) and to the local development database by the user after a backup and restore check. Not deployed to production.

Migration history: 0000 Better Auth tables; 0001 RBAC tables and triggers; 0002 RBAC hardening; 0003 `rate_limit` (applied to the local development database on 2026-12-15 after a verified backup); 0004 employee management (applied to the development database by the user after a backup); 0005 client management (applied to the development database by the user on 2026-12-16 after a backup and restore check; see below).

## Client management (migration 0005)

`db/migrations/0005_shocking_firebrand.sql` is additive (existing data untouched). Generated by `pnpm db:generate` from the Drizzle schemas, then extended by hand with:

- `chronexa_next_client_code()` (before `CREATE TABLE client`): `'CL-' || lpad(n, greatest(5, length(n)), '0')` from `client_code_seq`, so codes never truncate;
- `ALTER SEQUENCE client_code_seq OWNED BY client.code` (test resets restart it);
- the guard, no-truncate and deferred primary-contact triggers listed above;
- the ISO 3166-1 alpha-2 country list (249 rows, all active), matching `server/modules/reference-data/countries.ts`.

Tables: `country` (code, name, active), `reference_item` (generic category / label list: `marketplace`, `contact_channel`; later categories reuse it), `client`, `client_contact`. Sequence gaps are expected (rolled-back inserts) and codes are never reused.

`chronexa_app` gets `SELECT, INSERT, UPDATE` on `client`, `client_contact`, `reference_item`; `SELECT, UPDATE` on `country` (no `INSERT`: the list is preloaded); `USAGE` on `client_code_seq` (`nextval` only, no `setval`). Re-run `runtime-privileges.sql` after migrating, or creating clients fails.

Test resets truncate `client_contact`, `client` and `reference_item` but not `country`; they reset every country to active instead.

Status: applied to `chronexa_test` and, by the user on 2026-12-16, to the local development database after a backup and an isolated restore check. Not deployed to production; re-run `runtime-privileges.sql` on any server that uses `chronexa_app`.

## Limits

Triggers do not give complete protection against everyone:

- A **superuser** can bypass every trigger, for example with `SET session_replication_role = replica`, and can change any privilege.
- The **table owner** (`chronexa_owner`) can `ALTER TABLE … DISABLE TRIGGER`, drop triggers, or change the trigger functions. Migrations run as the owner, so a malicious or careless migration can remove these protections. Migrations are reviewed before deployment for this reason.
- Anyone with operating-system or backup access to the database server can change data outside PostgreSQL's controls.

These protections stop application bugs, compromised application credentials and ordinary SQL access through the runtime role. They do not replace restricting who holds the owner and superuser credentials, and they do not replace off-site backups.

Locally, the development and test databases use one superuser role that owns everything. The test cleanup relies on that: it switches to replica mode for one transaction to `TRUNCATE` the test database. Production must never be set up this way.
