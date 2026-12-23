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

The deployment that includes migration 0014 has further mandatory steps: see "Deploying migrations 0014 and 0015" below.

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

| Rule                                                                                                                                                             | Mechanism                                                                                                                  | Migration                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Audit entries cannot be updated or deleted                                                                                                                       | Row trigger `audit_log_append_only`; also no `UPDATE`/`DELETE` privilege for `chronexa_app`                                | 0001                     |
| `audit_log`, `employee`, `role` and `role_permission` cannot be truncated                                                                                        | Statement triggers `*_no_truncate`; also no `TRUNCATE` privilege                                                           | 0002                     |
| The Super Admin role cannot be changed, deleted or given grants, and no other role can become protected                                                          | `role_guard`, `role_permission_guard`, unique partial index                                                                | 0001                     |
| Only the protected account can hold Super Admin; it cannot be reassigned, deactivated or deleted; there is only one                                              | `employee_guard`, unique partial index, foreign key from `employee` to `user`                                              | 0001                     |
| Inactive or archived roles cannot be assigned, even when a deactivation or archive happens at the same moment                                                    | `employee_guard` locks the role row (`FOR SHARE`) before checking it                                                       | 0001, lock added in 0002 |
| Roles with employees cannot be deactivated or archived                                                                                                           | `role_guard`                                                                                                               | 0001                     |
| Roles are not deleted by the application                                                                                                                         | No `DELETE` privilege on `role` for `chronexa_app`                                                                         | runtime privileges       |
| Invitation tokens cannot be re-keyed, re-targeted, extended, reopened or deleted; only closing (consumed or revoked) and delivery bookkeeping may change         | Row trigger `employee_invitation_guard`; statement trigger `employee_invitation_no_truncate`; no `DELETE` privilege        | 0004                     |
| At most one open invitation per employee; a token hash is unique and is 64 hex characters                                                                        | Partial unique index `employee_invitation_open_uq`; unique constraint and `employee_invitation_hash_format_ck`             | 0004                     |
| An invitation is consumed or revoked, never both, and expires after it was created                                                                               | `employee_invitation_closed_once_ck`, `employee_invitation_expiry_ck`                                                      | 0004                     |
| An employee is inactive exactly when `deactivated_at` is set; `version` ≥ 1                                                                                      | `employee_deactivated_ck`, `employee_version_ck`                                                                           | 0004                     |
| Employee codes are unique ignoring case; codes, phones, titles and departments are well formed                                                                   | `employee_code_lower_uq`; `employee_code_format_ck`, `employee_phone_format_ck`, `*_not_blank_ck`                          | 0004                     |
| Clients, contacts, countries and reference items cannot be deleted or truncated                                                                                  | Guard triggers (42501), `*_no_truncate` statement triggers; no `DELETE`/`TRUNCATE` privilege                               | 0005                     |
| Client `id`, `code` and `created_at` never change; an archived client is read-only until an update clears `archived_at`                                          | `client_guard`                                                                                                             | 0005                     |
| Client codes `CL-00001`… come from `client_code_seq`, never reused, widening past `CL-99999` (`CL-100000`)                                                       | `chronexa_next_client_code()` default; unique `code`; `client_code_format_ck`                                              | 0005                     |
| Contacts never move between clients and cannot change while their client is archived                                                                             | `client_contact_guard` (locks the client `FOR SHARE`)                                                                      | 0005                     |
| At most one primary contact per client; a primary contact is active; a client with active contacts has exactly one primary at commit                             | Partial unique index `client_contact_primary_uq`; check; deferred constraint trigger `client_contact_primary_check`        | 0005                     |
| No duplicate contact email within a client (inactive included); no duplicate phone-only contact (same name and digits)                                           | `client_contact_email_uq`, `client_contact_phone_only_uq`                                                                  | 0005                     |
| A client's marketplace / preferred channel is a reference item of that category                                                                                  | Composite foreign keys to `reference_item (id, category)` with constant category columns (check)                           | 0005                     |
| Country codes are ISO alpha-2, unique and never change; referenced countries cannot be removed                                                                   | Primary key, `country_code_format_ck`, `country_guard`, `ON DELETE RESTRICT`                                               | 0005                     |
| The primary-contact check cannot pass on stale data: it takes a per-client advisory lock, then recounts with a fresh snapshot; refused in REPEATABLE READ        | `chronexa_client_contact_primary_check` (replaced)                                                                         | 0006                     |
| Projects, statuses, assignments, pricing, links and status history cannot be deleted or truncated (Zoho application associations may be deleted)                 | Guard triggers (42501), `*_no_truncate` statement triggers; `DELETE` granted only on `project_zoho_application`            | 0007                     |
| Project `id`, `code`, `client_id` and `created_at` never change                                                                                                  | `project_guard`                                                                                                            | 0007                     |
| New projects need an active client; projects of an archived client are read-only; reopening needs an active client                                               | `project_guard` (locks the client `FOR SHARE`)                                                                             | 0007                     |
| Only completed or cancelled projects can be archived; an archived project is read-only until an update clears `archived_at`                                      | `project_archived_closed_ck`, `project_guard`                                                                              | 0007                     |
| No direct move between closed statuses (completed ↔ cancelled): reopen first                                                                                     | `project_guard`                                                                                                            | 0007                     |
| A newly chosen status is active; a project's `status_category` always matches its status                                                                         | `project_guard` (locks the status `FOR SHARE`); composite foreign key `project_status_fk`                                  | 0007                     |
| Completion / cancellation columns are consistent with the status category; dates in order; text lengths bounded                                                  | `project_*_ck` checks                                                                                                      | 0007                     |
| Every status category keeps an active status; exactly one default status, which is active and open; categories never change; statuses are never deleted          | Deferred `project_status_set_check` (advisory lock + fresh snapshot), partial unique index, checks, `project_status_guard` | 0007                     |
| Every status change is recorded (append-only), including completion and cancellation details                                                                     | `project_status_history` (SECURITY DEFINER) and `project_status_change_guard`; no runtime `INSERT`                         | 0007                     |
| Child records (assignments, pricing, links, Zoho applications) never move between projects and are read-only when the project or its client is archived          | `project_child_guard` (locks client, then project, `FOR SHARE`)                                                            | 0007                     |
| An assignment starts current and only for an active employee; afterwards only its removal can be recorded, once; one current assignment per employee and project | `project_assignment_guard` (locks the employee `FOR SHARE`); partial unique index `project_assignment_current_uq`          | 0007                     |
| A client with open or on-hold, non-archived projects cannot be archived                                                                                          | `client_project_guard` on `client`                                                                                         | 0007                     |
| Pricing amounts are positive `numeric(19,4)` and fit the pricing model; currency is three letters                                                                | `project_pricing_*_ck` checks                                                                                              | 0007                     |
| Link URLs are http(s) without credentials or spaces                                                                                                              | `project_link_url_format_ck`                                                                                               | 0007                     |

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

Migration history: 0000 Better Auth tables; 0001 RBAC tables and triggers; 0002 RBAC hardening; 0003 `rate_limit` (applied to the local development database on 2026-12-15 after a verified backup); 0004 employee management (applied to the development database by the user after a backup); 0005 client management (applied to the development database by the user on 2026-12-16 after a backup and restore check; see below); 0006 client primary-contact lock and 0007 project management (applied to the development database by the user with `pnpm db:migrate` on 2026-12-16, before verification had passed; recorded hashes match the files; see below).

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

## Primary-contact concurrency (migration 0006)

`db/migrations/0006_client_contact_primary_lock.sql` replaces only the function `chronexa_client_contact_primary_check()`; the deferred constraint trigger from 0005 is unchanged. Snapshot `0006_snapshot.json` equals 0005 apart from its ids (no schema change).

Why: the 0005 check counted contacts with the snapshot of the committing statement. Two transactions that change _different_ contact rows of one client (for example one deactivates the only, primary contact while another adds an active non-primary contact) touch no common row and no unique index, so each could pass the check on data that the other was about to change.

How:

- **READ COMMITTED** (the application's level): the check first takes `pg_advisory_xact_lock(hashtextextended('chronexa:client-contacts:' || client_id, 0))`, then counts in a new statement. In READ COMMITTED each statement of a VOLATILE plpgsql function gets a new snapshot, and a transaction's commit becomes visible before its locks are released, so the second check waits and then sees the first transaction's result. The lock is held until the end of the transaction.
- **SERIALIZABLE**: the same lock serialises the checks; serializable snapshot isolation aborts one of two conflicting transactions (40001).
- **REPEATABLE READ**: the snapshot cannot move forward, so the check could still pass on stale data. It is refused (`0A000`, "use READ COMMITTED or SERIALIZABLE").

The services also lock the parent client row before changing contacts, so this is the last line of defence for direct SQL and future code. Tests: `server/modules/clients/tests/contact-primary-lock.test.ts` (two connections, `SET CONSTRAINTS ALL IMMEDIATE`, continue only when `pg_stat_activity` shows the waiting backend).

## Project management (migration 0007)

`db/migrations/0007_project_management.sql` is additive. Generated by `pnpm db:generate` from `server/modules/projects/schema.ts`, then extended by hand with:

- `chronexa_next_project_code()` (created after `project_code_seq` and **before** `CREATE TABLE project`, which uses it as the default): `'PRJ-' || lpad(n, greatest(5, length(n)), '0')`; codes never truncate (`PRJ-100000` after `PRJ-99999`) and are never reused; gaps are expected;
- `ALTER SEQUENCE project_code_seq OWNED BY project.code`;
- the triggers listed above, the `*_no_truncate` triggers, and the seed of the six default statuses (Not Started [default], In Progress, Under Review, On Hold, Completed, Cancelled; matching `DEFAULT_PROJECT_STATUSES`, checked by a test).

Tables: `project_status`, `project`, `project_assignment` (assignment periods), `project_zoho_application` (associations to `reference_item` category `zoho_application`, which starts empty), `project_status_change` (history), `project_pricing` (one row per project, optional), `project_link`. Enums: `project_status_category`, `project_priority`, `project_pricing_model`, `record_visibility`.

Lock order, used by the services and the triggers, so no two paths wait on each other in opposite orders: actor (employee, role, module settings `FOR SHARE`) → client `FOR SHARE` → project `FOR UPDATE` → status, employee and reference rows `FOR SHARE` (employees sorted by id). Client lifecycle changes take the client row and never lock projects; the client archive guard only reads them. Concurrency cases covered by deterministic two-connection tests in `server/modules/projects/tests/database.test.ts`:

- client archived or deactivated vs project created (both orders);
- client archived vs project reopened (both orders);
- status deactivated vs status chosen (both orders), and two deactivations of the last two active statuses of a category;
- employee deactivated vs assignment added;
- project archived vs child record changed;
- two employees assigning each other (shared locks only: no deadlock);
- two status changes with the same expected version (one wins).

The status set check and the client archive guard refuse REPEATABLE READ for the same reason as 0006.

`chronexa_app` gets `SELECT, INSERT, UPDATE` on `project`, `project_status`, `project_assignment`, `project_pricing`, `project_link`; `SELECT, INSERT, DELETE` on `project_zoho_application` (the only business-data `DELETE`); `SELECT` only on `project_status_change` (written by the SECURITY DEFINER trigger); `USAGE` on `project_code_seq`. Re-run `runtime-privileges.sql` after migrating, or creating projects fails.

Test resets truncate the project tables and re-seed `DEFAULT_PROJECT_STATUSES`.

Status: **applied** to the development database (user, 2026-12-16). `drizzle.__drizzle_migrations` has 8 rows; rows 7 and 8 carry the SHA-256 of `0006_client_contact_primary_lock.sql` (`18f1e6f3…`) and `0007_project_management.sql` (`6493b8f3…`), identical to the files. The six seeded statuses are present with Not Started as the only default. Because they are applied, 0006, 0007, their snapshots and journal entries must not be edited; any correction is a new additive migration. Tests apply them to `chronexa_test` automatically.

## Project restore guard (migration 0008, review L2)

Status: generated by the user (`pnpm db:generate --custom --name project_restore_guard`; `meta/0008_snapshot.json` equals 0007 apart from ids, journal idx 8); custom SQL written 2026-12-16; recorded in the development database with an old hash (see the mismatch below). Migrations 0000–0007 unchanged. Additive: 0007 is unchanged. Adds `chronexa_project_restore_guard()` and the BEFORE UPDATE trigger `project_restore_guard` on `project`: an UPDATE that clears `archived_at` must clear `archived_by`, add exactly one to `version`, and change nothing else except `updated_by` / `updated_at` (compared as `to_jsonb(NEW) - bookkeeping` vs `to_jsonb(OLD) - bookkeeping`); otherwise 42501. BEFORE triggers run in name order, so `project_guard` (0007) still refuses a restore under an archived client first. Tests: `server/modules/projects/tests/restore-guard.test.ts`.

**Hash mismatch found by the user (2026-12-16).** The development database had recorded 0008 with a hash that does not match the final file. It had been migrated while `0008_project_restore_guard.sql` was still the empty Drizzle placeholder. `chronexa_project_restore_guard()` and the `project_restore_guard` trigger are missing there. Drizzle skips recorded migrations, and an applied migration is never edited, so the guard is delivered again by migration 0010 (below). Databases migrated from scratch, such as `chronexa_test` and any new server, ran the final 0008 and already have the guard; 0010 is harmless there.

## Project restore guard, re-applied (migration 0010)

Status: generated by the user (`pnpm db:generate --custom`; journal idx 10; `meta/0010_snapshot.json` equals 0009 apart from ids); custom SQL written 2026-12-16; **applied** to the development database (user, 2026-12-19). Migrations 0000–0009 and their journal entries are unchanged.

`db/migrations/0010_project_restore_guard.sql` is additive and idempotent. It runs three statements:

1. `CREATE OR REPLACE FUNCTION "chronexa_project_restore_guard"()`, with the same body as 0008 (checked by a test);
2. `DROP TRIGGER IF EXISTS "project_restore_guard" ON "project"`;
3. `CREATE TRIGGER "project_restore_guard" BEFORE UPDATE ON "project"`.

It reads and changes no rows. The only lock is the short `ACCESS EXCLUSIVE` lock that the trigger DDL takes on `project`. Whether or not 0008 created the objects, the end state is the same. The rule is the one described under 0008.

No privilege change: the trigger runs as the statement's role and only reads `NEW` and `OLD`. No `runtime-privileges.sql` change is needed.

Tests in `server/modules/projects/tests/restore-guard.test.ts`:

- the 0010 text: its three statements, and the same body and message as 0008;
- after all migrations, exactly one enabled `project_restore_guard` trigger calling the guard;
- the development-database case: drop both objects in a transaction, run the 0010 statements, check that a plain restore succeeds and a restore that also renames is refused, then roll back;
- running 0010 twice where 0008 already created the guard;
- the existing restore cases: a plain restore succeeds; a restore combined with a change to name, priority, description, internal notes, deadline, completion date, owner or status is refused; `archived_by` and version rules; archived client; the restore service.

**Checking a database for this problem.** Compare the recorded hashes with the files, and check that the objects exist:

```sql
SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id;
SELECT tgname, tgenabled FROM pg_trigger
 WHERE tgrelid = 'project'::regclass AND tgname = 'project_restore_guard';
SELECT proname FROM pg_proc WHERE proname = 'chronexa_project_restore_guard';
```

```bash
sha256sum db/migrations/*.sql
```

The `hash` column is the SHA-256 of each file's contents. After 0010 the database must show one trigger with `tgenabled = 'O'` and the function. The old 0008 row keeps its old hash; that is expected and must not be "fixed" by editing the row or the file.

## Task and milestone management (migration 0009)

Status: generated by Claude with the user's approval (`pnpm db:generate --name task_milestone_management`, run once; journal idx 9, `meta/0009_snapshot.json` untouched), custom SQL written 2026-12-16. **Applied** to the development database (user, 2026-12-16, as reported). Migrations 0000–0008, their snapshots and journal entries are unchanged. Because it is applied, 0009 and its journal entry must not be edited.

`db/migrations/0009_task_milestone_management.sql` is additive. Generated from `server/modules/tasks/schema.ts`, then extended by hand with:

- `chronexa_next_task_code()` (after `task_code_seq`, before `CREATE TABLE task`): `TSK-00001`, never truncated or reused; `ALTER SEQUENCE task_code_seq OWNED BY task.code`;
- the guards below, six `*_no_truncate` triggers, and the seed of the six default task statuses (To Do [default], In Progress, In Review, Blocked [on hold], Done, Cancelled; matching `DEFAULT_TASK_STATUSES`, checked by a test).

Tables: `task_status`, `milestone`, `task`, `task_assignment` (assignment periods), `task_dependency`, `task_status_change` (history). Enum: `milestone_status`. Tasks reuse `project_status_category`, `project_priority` and `record_visibility`. Parents, milestones, dependencies and assignments use composite foreign keys `(project_id, …) → (project_id, id)`, so they never cross projects.

What the triggers enforce (42501 for read-only and immutability, 23514 for business rules):

- **Never deleted:** tasks, milestones, task statuses, task assignments, status history. Only `task_dependency` rows are deleted; they are never updated. Codes, projects, ids and `created_at` never change.
- **Read-only parents:** tasks, milestones, assignments and dependencies of an archived client, an archived project, or a completed or cancelled project are read-only. One exception: in a completed or cancelled (not archived) project, the removal of a current task assignment can be recorded when its employee is no longer eligible.
- **Statuses:** a new task starts open or on hold, with an active status. A closed task is reopened before it is closed differently. Task statuses follow the 0007 rules: the category is fixed, every category keeps an active status, and exactly one default exists (deferred set check).
- **Milestones:** a new milestone starts open. Tasks are linked only to an open milestone.
- **Tree:** at most 10 levels, counting the height of a moved subtree. No cycles. Nothing is added, moved or reopened under a completed or cancelled task. No dependency may link a task to its own ancestor or subtask, before or after a move.
- **Dependencies:** no cycles, no ancestor/subtask pairs, and at most 50 predecessors per task.
- **Completion:** a task is not completed while a subtask or a predecessor is open or on hold. A project is not completed while open or on-hold tasks or open milestones remain. It is not cancelled until those are cancelled; the service cancels them first in the same transaction, after the user confirms.
- **Ownership (C3, no exception):** the owner and every current assignee of an open task in a non-archived project are active employees who are the project owner or a current team member. This is checked immediately when an owner or assignee is chosen, or a task is created or reopened, through `chronexa_lock_task_member`. It is also checked at commit by the deferred `chronexa_task_ownership_check`, fired by task, task assignment, project owner, team removal and employee status changes. New and reopened tasks also need an active project owner.
- **Project owners:** a new or changed project owner is an active employee (`project_owner_guard`). An employee who owns a non-archived project cannot be made inactive (`employee_project_owner_guard`). The deactivation must first pass those projects to an active replacement in the same transaction. Archived projects keep their owner and never block. A restore does not re-check the owner. Such a project then refuses new and reopened tasks until it has an active owner.
- **History:** `task_status_change` is written only by the SECURITY DEFINER trigger. It gets one row on creation and one per status change, with category and due-date snapshots. It is append-only.

Lock order, for the services and the triggers:

1. actor;
2. client `FOR SHARE`;
3. project (`FOR SHARE` from task and child guards, `FOR UPDATE` from project changes);
4. task;
5. related tasks (parent, then predecessors in id order);
6. status, milestone, employee and team-assignment rows `FOR SHARE`.

Deactivation locks:

1. the employee's non-archived owned projects `FOR UPDATE`, and the other projects with their work `FOR SHARE`;
2. their open tasks and current task assignments;
3. the employee rows last, in id order.

Tree and dependency checks take the per-project advisory lock `chronexa:task-tree:<project>` and then read a new snapshot.

The commit-time ownership check takes one global advisory lock, `chronexa:task-ownership`, held from the first deferred check to the end of the commit. This is a deviation from the plan's per-project lock: one transaction's checks can touch several projects, and per-project locks taken in different orders by two committing transactions could deadlock. The task status set check uses `chronexa:task-statuses`. All snapshot-dependent checks refuse REPEATABLE READ (0A000), as in 0006.

Concurrency cases covered by deterministic two-connection tests in `server/modules/tasks/tests/concurrency.test.ts`. Each runs in both orders unless noted, and checks the winner, no deadlock (40P01) and a valid final ownership state:

- deactivating a project owner vs changing that project's owner;
- deactivating an employee vs making them the owner of another project;
- deactivating a project owner with replacement R vs deactivating R;
- deactivating a team member vs assigning them to a task, creating a task they own, reopening a task they own, or removing them from the team;
- two moves forming a cycle, and two dependencies forming a cycle (one order each);
- a subtask insert vs parent completion;
- a predecessor reopened or added vs successor completion (one order each);
- a task insert vs project completion.

Archived projects untouched by deactivation, the closed-project removal exception and the inactive-owner path are in `ownership-db.test.ts`; the other rules are in `database.test.ts`.

`chronexa_app` gets:

- `SELECT, INSERT, UPDATE` on `task_status`, `milestone`, `task` and `task_assignment`;
- `SELECT, INSERT, DELETE` on `task_dependency`;
- `SELECT` only on `task_status_change`;
- `USAGE` on `task_code_seq`.

The guards lock rows `FOR SHARE` while running as that role, which the existing `UPDATE` grants on `client`, `project`, `project_assignment` and `employee` allow. Re-run `runtime-privileges.sql` after migrating, or creating tasks fails. Runtime-role test: `db-hardening.test.ts` ("task tables (migration 0009)").

Test resets truncate the task tables and re-seed `DEFAULT_TASK_STATUSES`.

Known effect before T7: the current Employees deactivation does not yet pass a project owner's projects to a replacement, so deactivating an employee who owns a non-archived project is refused by the database: 23514, "Transfer this employee's projects to an active owner first".

## Task comments (migration 0011)

Status: generated by Claude with the user's approval (`pnpm db:generate --name task_comments`, run once on 2026-12-17; journal idx 11, `meta/0011_snapshot.json` created by drizzle-kit; the generated diff contained only `task_comment`). Custom SQL appended by hand. **Applied** to the development database; the recorded SHA-256 matches the file (user, 2026-12-19). Migrations 0000–0010, their snapshots and journal entries are unchanged.

Table `task_comment`: `id`, `task_id` and `project_id` (composite foreign key `(project_id, task_id) → task(project_id, id)`, restrict), `author_user_id` (restrict), `body` (text, not blank, at most 5,000 characters), `visibility` (`record_visibility`, checked to be `internal`), `created_at`, `edited_at`, `removed_at`, `removed_by` (set null), `version`. Indexes: `(task_id, created_at)` and `(project_id)`.

Trigger `task_comment_guard` (`chronexa_task_comment_guard()`), BEFORE INSERT, UPDATE and DELETE, and `task_comment_no_truncate`:

- comments are never deleted or truncated (42501);
- a new comment starts unedited, not removed, version 1, and is not dated in the future (23514; a past date is allowed and only shortens the edit window, which the tests use);
- id, task, project, author, visibility and creation time never change; a removed comment never changes again (42501);
- the text changes only within 15 minutes of `created_at` by the database clock, never together with removal, and an edit records a new `edited_at` (23514);
- the client and the project are locked `FOR SHARE` (lock order of 0009); comments of an archived client, an archived project or a completed or cancelled project are read-only, with the 0009 messages.

Service lock order for comment writes: actor → client `FOR SHARE` → project `FOR SHARE` → task `FOR SHARE` → comment `FOR UPDATE`. The guard messages are mirrored in `TASK_COMMENT_DB_MESSAGES` (checked against the migration text by `tasks/tests/comments.test.ts`); `TASK_DB_MESSAGES` stays tied to 0009.

`chronexa_app` gets `SELECT, INSERT, UPDATE` on `task_comment` (no `DELETE`); re-run `runtime-privileges.sql` after migrating. Test resets truncate `task_comment`.

## Task services lock order (T8–T14)

- Task status change: actor → client → project `FOR SHARE` → (reopening a subtask, revised 2026-12-18) its parent `FOR SHARE` → task `FOR UPDATE` → parent `FOR SHARE` again (reopening; already held) / open descendants `FOR UPDATE` in id order (cancelling with "cancel subtasks") → status, then employee and team rows `FOR SHARE`.
- Project completion and cancellation: the project `FOR UPDATE` (Projects), then the project's open tasks and open milestones `FOR UPDATE` in id order, then the cancelled task status `FOR SHARE`.
- Dependencies: the successor and the predecessor `FOR SHARE` in ascending id order (the task rows are not changed); the 0009 trigger then serialises additions in a project with the tree advisory lock.
- Bulk changes (revised 2026-12-18): actor → the bulk advisory lock `hashtextextended('chronexa:task-bulk:<project id>', 0)` of every project in id order (bulk changes of one project run one after the other) → every client `FOR SHARE` in id order → every project `FOR SHARE` in id order → first pass, in id order: related task rows that are not selected (parents of tasks being reopened, predecessors of tasks being completed) `FOR SHARE`, and selected tasks that are the parent of a selected closed task `FOR UPDATE` (any operation) → every other selected task `FOR UPDATE` in id order → statuses, the milestone, the employee rows once in id order, then team rows per project in id order. Once the selected tasks are locked, each `version` is compared with the version the user selected, and the related set is read again (a parent or predecessor that appeared meanwhile refuses the request as stale); nothing is written before both checks. Shared rule with single changes: related rows (a parent) are locked before the task itself, so a bulk change selecting a parent and its closed child and a single reopening of that child both start at the parent. Tested for the waits found in the reviews (parent completed, cancelled, moved or reopened under; predecessor changed; selected parent and child vs a single reopening; two bulk changes). **Not deadlock-free:** a single move locks the moved task before its new parent, so a bulk change selecting both can still form a cycle; removing it needs one id-ordered protocol across every task service, including the rows the 0009 triggers lock (a larger change, not made). PostgreSQL detects the cycle and rolls one transaction back whole; the service reports "Another change happened at the same time. Please try again." (tested: no row or audit change, the retry succeeds).
- Completion blockers: open descendants at any depth are read with a recursive query on `parent_task_id` while the task is held `FOR UPDATE`. The 0009 database guard checks direct subtasks; migration 0012 (below) checks every depth.

## Task completion guard at every depth (migration 0012)

Status: approved 2026-12-18. The user generated the empty custom migration (`pnpm db:generate --custom --name task_completion_descendants`; journal idx 12, `meta/0012_snapshot.json` as generated); Claude wrote `db/migrations/0012_task_completion_descendants.sql`. **Applied** to the development database; the recorded SHA-256 matches the file (user, 2026-12-19). Migrations 0000–0011, their snapshots and journal entries are unchanged.

- **Additive.** New function `chronexa_task_open_descendants_guard()` (plpgsql, not SECURITY DEFINER) and trigger `task_guard_open_descendants`, `BEFORE UPDATE ON task FOR EACH ROW WHEN (NEW.status_category = 'completed' AND OLD.status_category IS DISTINCT FROM 'completed')`. `chronexa_task_guard()` (0009) is not replaced. BEFORE triggers of one event fire in name order, so `task_guard` (every 0009 check: REPEATABLE READ refusal, direct subtasks, predecessors, depth, locks) runs first.
- **Rule.** A recursive query down `parent_task_id`, bounded at 11 levels (maximum nesting is 10; the bound only stops a corrupt tree from looping), refuses the change when any descendant is open or on hold, including below cancelled or completed subtasks: `'A task cannot be completed while it has open subtasks'`, `check_violation` (same message and code as 0009, so the error mapping is unchanged).
- **Isolation (stricter than 0009).** Completing a task is refused in any isolation level other than READ COMMITTED: `'Tasks can only be completed in a READ COMMITTED transaction'`, `feature_not_supported` (0A000). 0009 already refuses REPEATABLE READ; 0012 also refuses SERIALIZABLE, because a serializable snapshot taken before a READ COMMITTED transaction inserts or reopens a subtask does not see it, and serializable conflict detection does not cover READ COMMITTED writers or `FOR SHARE` locks. The application always uses READ COMMITTED; only direct SQL in SERIALIZABLE is affected. Other updates in SERIALIZABLE are unaffected.
- **Concurrency (no new locks).** The trigger only reads. A descendant can become open, or appear, only under an open parent: 0009 refuses inserting or moving under a closed task and reopening under a closed parent, and locks that parent `FOR SHARE`. If that parent is the task being completed, the completion's `FOR UPDATE` and their `FOR SHARE` serialise on its row, and the trigger (run after the row lock is taken, with a new READ COMMITTED snapshot per statement) sees whatever committed first. If the parent is deeper, closing it waits for them; so a snapshot that sees it closed also sees the change, and a snapshot that sees it open refuses the completion anyway. Once the task is completed, 0009 refuses every way to open something below it. A recursive read alone would not be enough; the argument rests on those 0009 locks and on READ COMMITTED.
- **No data or privilege changes.** Historical rows are never modified: the trigger fires only on a transition to completed. The runtime role already reads `task`; `runtime-privileges.sql` needs no change.
- **Before applying,** list completed tasks that already have an open or on-hold descendant (read-only; they stay as they are, are reported, and are not repaired; such a task can still be edited and reopened, only a new completion is checked):

```sql
with recursive down(root_id, id, depth) as (
  select t.id, c.id, 1
    from task t join task c on c.parent_task_id = t.id
   where t.status_category = 'completed'
  union all
  select down.root_id, c.id, down.depth + 1
    from task c join down on c.parent_task_id = down.id
   where down.depth < 11
)
select down.root_id as task_id, count(*)::int as open_descendants
  from down join task d on d.id = down.id
 where d.status_category in ('open', 'on_hold')
 group by down.root_id
 order by down.root_id;
```

Tests: `server/modules/tasks/tests/completion-guard.test.ts` — migration text, trigger order and definition, direct SQL at every depth (direct subtask, grandchild, below a cancelled subtask, on hold, fully closed tree, 10 levels), READ COMMITTED races against completion (insert, reopen and move at the parent level in both orders and below a cancelled subtask while it is closed), REPEATABLE READ and SERIALIZABLE refusals, historical inconsistent rows and the check query (rolled-back transactions). They fail until 0012 is applied to `chronexa_test`.

## Timesheets (migration 0013)

Status update (2026-12-18, Batch 2): 0013 is **applied** to the development database, with a matching SHA-256 (user, 2026-12-19), **and must not be modified** (nor any earlier migration or the migration metadata). Batch 2 (pages, pickers, integrations) needs no schema change: picker searches use existing keys (`time_entry_user_date_idx` for the employee filter's `EXISTS`, the project and task keys for the others).

Earlier status (2026-12-18): **generated, custom SQL appended, not applied.** The user generated `db/migrations/0013_timesheets.sql` (journal idx 13, `meta/0013_snapshot.json`) with `pnpm db:generate --name timesheets`; the generated part holds only the enum `time_entry_mode` and the four tables with their keys, indexes and checks. Claude appended the custom guard SQL below the generated statements (marked `-- guards`) and deleted the draft `db/drafts/0013_timesheets_custom.sql`. Journal and snapshot come only from drizzle-kit. Migrations 0000–0012 are unchanged. **Do not apply 0013 before 0011 and 0012 are verified and applied** (as of 2026-12-18 the development database has 0000–0010 only).

Correction (2026-12-18, after the first manual test run): the custom SQL of 0013 (unapplied to the development database; the test database is recreated from the migrations on every run) was tightened: session ends are strict (`ended_at <= now()`, the 5-minute tolerance removed); a session change needs its entry written in the same transaction; a replacement link must point to an entry inserted by the same transaction, of the same employee, date and duration, in another project. Second correction (2026-12-18): "the same transaction" is judged by the row's `xmin` (`chronexa_time_written_here`), not by a timestamp, which direct SQL could match; the forced `updated_at` was removed. Rows written inside a savepoint do not count (fails closed; the services never use savepoints for time rows). No schema change, so no new migration; journal and snapshot are unchanged (0013 `prevId` = 0012 `id`). These corrections need fresh manual verification.

Tables:

- `time_entry`: `id`; `user_id` → `employee.user_id` (restrict); `project_id` → `project` (restrict); `task_id` with the composite foreign key `time_entry_task_fk (project_id, task_id) → task(project_id, id)` (a task of the same project only); `work_date` (date, company timezone); `mode` (`time_entry_mode`: `duration`, `sessions`); `entered_minutes`, `sessions_minutes`, `override_minutes`, `override_reason` (≤ 500); `duration_minutes` (1–1,440, equal to the override, else the entered or session value); `billable_minutes` (0–duration); generated `non_billable_minutes`; `description` (≤ 2,000, not blank); `client_request_id` + `request_hash` (64 hex; unique with `created_by`); `voided_at`, `voided_by`, `void_reason` (≤ 500; voided ⇔ reason), `replaced_by_entry_id` (self reference, unique, only when voided, never itself); `version` (≥ 1); `created_*`, `updated_*`. Unique `(id, user_id)` is the target of the session foreign key. Indexes: `(user_id, work_date)`, `(project_id, work_date)`, `(project_id, task_id)`, `task_id` (where set), `work_date`.
- `time_entry_session`: `id`; `(time_entry_id, user_id) → time_entry(id, user_id)`; `started_at`, `ended_at` (timestamptz; end after start, at most 24 hours, whole minutes); generated `minutes`; `superseded_at`, `superseded_by`; `created_*`. Indexes: current sessions per entry; `(user_id, started_at)` over current sessions (overlap warnings).
- `time_budget`: `id`; `project_id`; `task_id` (composite foreign key `time_budget_task_fk`); `proposed_minutes`, `approved_minutes`, `estimated_minutes` (each null or 0–6,000,000); `version`; `created_*`, `updated_*`. Unique per project (task null) and per task.
- `project_time_setting`: `project_id` (primary key → project); `billable_by_default` (default true); `version`; `created_*`, `updated_*`.

Guards (custom SQL; messages mirrored in `TIME_DB_MESSAGES`, checked against the migration text by `timesheets/tests/database.test.ts`):

- `chronexa_company_timezone()` returns `Asia/Dhaka` (immutable); a test keeps it equal to `DEFAULT_COMPANY_TIMEZONE`. Changing the company timezone needs a new migration replacing this function.
- No DELETE (42501) on any of the four tables and no TRUNCATE (statement triggers).
- `time_entry` (`time_entry_guard`, BEFORE INSERT/UPDATE/DELETE): employee, project, creation details and the idempotency key never change (42501); inserts start at version 1, not voided; every update increases `version` by exactly one (23514); a voided entry never changes (42501); voiding changes only the void columns, `version` and `updated_*` (23514); the client then the project are locked `FOR SHARE` and archived ones refuse every write (42501); on insert, and when `work_date` changes, the work date must not be after today in the company timezone and the employee must be eligible on it (employee `FOR SHARE`, assignment rows `FOR SHARE`; inserts also need an active employee) (23514).
- `time_entry_session` (`time_entry_session_guard`): a session is never changed or deleted, only superseded once (42501); sessions of a voided entry never change (42501); inserts lock the entry `FOR UPDATE` (serialising concurrent session writes), start on the entry's work date in the company timezone, end at or before `now()` (strict; the service checks against the same transaction `now()`) and do not overlap a current session of the same entry (23514). At commit, a session written in a transaction needs its entry written in the same transaction (42501), so every session change raises the entry's version and passes the entry's lifecycle rules (archive, void, eligibility). "Written" is judged by the entry row's `xmin` (the writing transaction's id, a system column), so a lock without a write, or a matching timestamp, never counts.
- Replacement links (`time_entry_guard`): `replaced_by_entry_id`, set only when voiding, must point to an entry inserted by the same transaction (`xmin` and version 1: never an older or merely updated entry), of the same employee, work date and duration, in another project, not voided (23514); one replacement per original (`time_entry_replaced_by_uq`, 23505); a voided original never changes again (42501).
- Deferred constraint triggers on both tables (`time_entry_sessions_check`, `time_entry_session_sessions_check`): at commit, `sessions_minutes` equals the sum of current sessions, a duration entry has no current session, a sessions entry has at least one, and every current session starts on the work date (23514). The order of writes inside one transaction does not matter.
- Time entries and sessions are written only in READ COMMITTED (0A000): eligibility, overlap and archive checks read fresh rows after taking their locks.
- `time_budget` and `project_time_setting` (`chronexa_time_plan_guard`): project, task and creation details never change; version 1 then +1; archived client or project read-only. Completed and cancelled projects stay writable.

Runtime privileges: `SELECT, INSERT, UPDATE` on the four tables (no DELETE, no sequence). Re-run `runtime-privileges.sql` after migrating. Test resets truncate the four tables.

### Timesheets lock order

Entry writes: actor (`lockActor`) → entry read in scope (no lock) → clients `FOR SHARE` in id order → projects `FOR SHARE` in id order (re-read inside `projects.view`) → tasks `FOR SHARE` in id order (hidden ones locked, never returned) → entry `FOR UPDATE` (version and void checked) → employee `FOR SHARE` → the employee's assignment rows of the project `FOR SHARE` → billing default `FOR SHARE` → insert/update → (sessions) the guard re-locks the entry `FOR UPDATE`. The database guard repeats client → project → employee → assignments in the same order. Moves lock both projects together in id order before any task or entry. Planned hours: actor → client → project → task `FOR SHARE` → budget `FOR UPDATE`; billing default: actor → client → project → setting `FOR UPDATE`.

Interaction with other modules (source review; races tested in `timesheets/tests/concurrency.test.ts`): team removal, project archive, project status changes and cancellation take the project `FOR UPDATE` after the client, so an entry write waits on the project or makes them wait, and sees the outcome with a fresh snapshot. Task status changes lock project then task, as entry writes do; an entry insert only takes `FOR KEY SHARE` on the task through the foreign key, which never conflicts with a status update. **Not deadlock-free in every combination:** (1) a self-service write by employee X share-locks X's employee row first (`lockActor`) while X's deactivation locks projects before X's employee row `FOR UPDATE`; (2) an entry write touching two tasks (moving between tasks) can form a cycle with a bulk task change whose first pass holds a higher-id selected parent `FOR UPDATE`. In both cases PostgreSQL rolls one transaction back whole and the service reports a retryable conflict; the same patterns already exist in the Tasks module (DATABASE.md "Task services lock order").

## Finance (migration 0014)

Status (2026-12-19): **covered by the automated tests the user ran; applied to the development database with a matching SHA-256; not deployed to production** (see "Migrations 0014 and 0015 in the development database"). Finance Batches 2 and 3 needed no further migration (salary, recalculation and snapshot tables, guards and privileges are all in 0014). The Drizzle schema is `server/modules/finance/schema.ts` (registered in `db/index.ts` and `drizzle.config.ts`). `db/migrations/0014_finance.sql` holds the drizzle-kit statements and, below the `-- guards` marker, the custom guard SQL. Journal and snapshot come only from drizzle-kit. Migrations 0000–0013 and their metadata are unchanged. A database that already ran 0014 without the guards never gets them and must be restored or recreated. The local database may lack the `chronexa_app` role.

Types: money `numeric(19,4)` (validated to the currency's minor units in the services); USD rates `numeric(18,12)` (> 0, at most 6 integer digits); percentages `numeric(7,4)` (0–100); cost snapshots `numeric(28,10)`. Generated USD columns are `round(value × usd_rate, 2)`; `amount × usd_rate < 1e15` is checked so they never overflow. Rounding is half away from zero in both PostgreSQL and `lib/money.ts`.

Tables:

- `finance_currency`: `code` (ISO, primary key), `is_active`, `version`. USD seeded by the migration and always active (check). Only activated codes have rows.
- `project_finance`: `project_id` (primary key → project), `billing_start_month`, `billing_end_month` (first day of a month; end ≥ start), `billing_confirmed_at`, `contract_usd_rate` (> 0), `version`. Also the per-project finance lock row (created on first use).
- `project_rate_period`: `project_id`, `rate_kind` (`hourly_rate`, `monthly_amount`), `effective_from` (monthly: first of a month), `amount` > 0, `currency_code`, void columns, `version`. Unique active `(project_id, rate_kind, effective_from)`.
- `task_price`: `task_id` (primary key), `project_id` with the composite foreign key `(project_id, task_id) → task(project_id, id)`, `amount` (null = not set; ≥ 0, explicit zero allowed), `currency_code`, `version`.
- `finance_fee_rule`: `kind` (`marketplace`, `processing`), category-pinned `marketplace_id` / `payment_method_id`, `project_id`, `task_id` (composite foreign key), `basis` (`gross`, `after_marketplace_fee`; marketplace rules gross only), `percent`, `fixed_amount` + `fixed_currency`, `effective_from`, `deactivated_at/by`, `version`. Null-safe unique index over kind, every dimension (`coalesce` to the zero uuid) and `effective_from` among active rules.
- `finance_transaction`: `project_id`, `task_id` (composite foreign key), `kind` (`payment`, `refund`, `exemption`), `occurred_on`, `currency_code`, `amount` > 0, `usd_rate`, generated `amount_usd`, `contract_currency`, `settled_amount` > 0 (equal to the amount in the contract currency), category-pinned marketplace and payment method, `marketplace_fee` / `processing_fee` (≥ 0, together ≤ amount), their calculated amounts, rule ids and generated USD values, `refund_of_id` (self), `transaction_reference` (≤ 200), `notes` (≤ 2,000), `reason` (≤ 500, exemptions), `client_request_id` + `request_hash` (unique with `created_by`), void columns, `replaced_by_id` (self, unique, only when voided, never itself), `version`. A per-kind check fixes which columns each kind uses (exemption: no rate, fees, marketplace, method or reference; contract currency; reason). Indexes: project + date, date, refund_of, method + lower(reference) of active rows, marketplace.
- `employee_cost_rate` (services Batch 2): `user_id` → employee, `effective_from`, `monthly_salary` ≥ 0, `salary_currency`, `monthly_minutes` 1–44,640, `usd_rate` (1 for USD), void columns, `replaced_by_id`. Unique active `(user_id, effective_from)`.
- `finance_cost_recalculation` (Batch 2): optional `user_id`, `from_date` ≤ `to_date`, `reason`, `created_*`. Append-only.
- `time_entry_cost` (Batch 2): `time_entry_id`, `entry_version`, `user_id`, `project_id`, `task_id`, `work_date`, `duration_minutes`, `cost_rate_id` (null = unknown), `cost_usd` (null ⇔ no rate), `recalculation_id`, `superseded_at`, `superseded_by_recalculation_id`. Unique current snapshot per `(time_entry_id, entry_version)`.

Guards (custom SQL; messages mirrored in `FINANCE_DB_MESSAGES` and `PRICING_FINANCE_GUARD_MESSAGES`, checked against the migration text by `finance/tests/database.test.ts`):

- No DELETE (42501) and no TRUNCATE on any of the nine tables. Versioned rows start at 1 and increase by exactly one (23514).
- `project_finance`, `task_price`: project and creation details never change; archived client or project read-only.
- Payments, exemptions and rate periods must use the currency of the project's `project_pricing` row (read `FOR SHARE`; no pricing row = refused, 23514). Refunds follow their payment instead.
- `project_rate_period`, `finance_fee_rule`, `employee_cost_rate`: immutable after insert except one final void / deactivation; a salary replacement must be a new period of the same employee inserted by the same transaction (`xmin`).
- `finance_transaction`: READ COMMITTED only (0A000); inserted not voided and not in the future (company timezone); archived client or project read-only; a refund locks its payment `FOR UPDATE` and must match an active payment's project, currency, contract currency and task, not dated before it; the only update is one final void; a payment with active refunds cannot be voided; a replacement must be of the same kind, project and payment, inserted by the same transaction, version 1, not voided.
- Deferred constraint trigger `finance_transaction_refund_limits`: at commit, active refunds of a payment never exceed its amount, settled amount and each fee (fresh read after the payment lock, so concurrent refunds are checked one after the other).
- `project_pricing_finance_guard` (on the 0007 table): once a project has any ledger record, rate period or task price amount (voided included), a pricing write needs the project's `project_finance` row written in the same transaction (only Finance does that) (42501); the contract currency never changes while active records use another currency (23514). Projects without financial records are unaffected. Pricing writes are READ COMMITTED only (0A000). The guard is in the database, so it also holds while Finance is disabled.
- `finance_cost_recalculation`: no update or delete. `time_entry_cost`: superseded once only; must match its entry's user and project, a version that exists (for the current version also the duration, work date and task) and a non-voided salary period of the same employee effective on the work date; `cost_usd = round(duration × salary × usd_rate ÷ monthly_minutes, 10)`. **It does not check archiving:** only the cost service keeps snapshots of archived projects and clients unchanged (client and project locked `FOR SHARE`, archived ones skipped). Enough while that service is the only writer; add a guard in a new migration before anything else writes costs ([SECURITY.md](SECURITY.md)).

Runtime privileges: `SELECT, INSERT, UPDATE` on eight tables and `SELECT, INSERT` on `finance_cost_recalculation` (no DELETE). Re-run `runtime-privileges.sql` directly after migrating, see "Deploying migrations 0014 and 0015". Test resets truncate the nine tables (replica mode) and re-insert USD.

### Deploying migrations 0014 and 0015

**Mandatory for production and staging, also when Finance stays disabled.** The new guard on `project_pricing` reads the Finance tables with the rights of the role that writes. Between the migration and the privileges, `chronexa_app` has no rights on them, so every pricing change in Projects fails.

`pnpm db:migrate` applies every pending migration in journal order and in one transaction: 0014, then 0015, or neither. 0015 uses nothing from 0014 and changes no existing table. The current `runtime-privileges.sql` names the tables of both, so run it once, **after both**; it fails while the 0015 tables are missing.

1. Back up the database and check that the backup can be restored.
2. Stop the application, or keep all traffic away from it. Leave it so until step 6.
3. As `chronexa_owner`: `pnpm db:migrate`.
4. Directly afterwards, as `chronexa_owner`:
   `psql "$DATABASE_MIGRATION_URL" -v ON_ERROR_STOP=1 -f db/provisioning/runtime-privileges.sql`.
   If it fails, do not continue.
5. Verify with the **actual runtime role**: connect with the production `DATABASE_URL` (`chronexa_app`), not as the owner or an administrator. The automated tests do not replace this: the Finance tests check only the text of the grants. All three checks must pass:

   a. The role is not privileged. Must return `chronexa_app`, `f`, `0`:

   ```sql
   SELECT current_user,
          (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
          (SELECT count(*) FROM pg_tables
            WHERE schemaname = 'public' AND tableowner = current_user) AS owned_tables;
   ```

   b. The Finance privileges are exact. Must return no rows:

   ```sql
   SELECT t FROM unnest(ARRAY['finance_currency', 'project_finance', 'project_rate_period',
     'task_price', 'finance_fee_rule', 'finance_transaction', 'employee_cost_rate',
     'time_entry_cost', 'finance_cost_recalculation']) AS t
    WHERE NOT has_table_privilege(t, 'SELECT')
       OR NOT has_table_privilege(t, 'INSERT')
       OR has_table_privilege(t, 'UPDATE') = (t = 'finance_cost_recalculation')
       OR has_table_privilege(t, 'DELETE')
       OR has_table_privilege(t, 'TRUNCATE');
   ```

   c. A pricing change works, and nothing is kept. Use a project that has pricing, has no financial records, and is not archived (nor its client). Must report `UPDATE 1`; `UPDATE 0` means the guard did not run and proves nothing:

   ```sql
   BEGIN;
   UPDATE project_pricing SET version = version + 1 WHERE project_id = '<project id>';
   ROLLBACK;
   ```

   d. The Tags privileges are exact. Must return no rows:

   ```sql
   SELECT t.name FROM (VALUES
     ('tag', true, true, false), ('tag_commission_rule', true, true, false),
     ('tag_developer', true, false, true), ('tag_commission', true, false, false),
     ('tag_commission_share', true, false, false), ('tag_status_change', false, false, false)
   ) AS t(name, ins, upd, del)
    WHERE NOT has_table_privilege(t.name, 'SELECT')
       OR has_table_privilege(t.name, 'INSERT') <> t.ins
       OR has_table_privilege(t.name, 'UPDATE') <> t.upd
       OR has_table_privilege(t.name, 'DELETE') <> t.del
       OR has_table_privilege(t.name, 'TRUNCATE');
   ```

   If production has no project for check c yet, do that check on staging with the same two roles, and save the pricing of the first production project before opening traffic.

6. Only when every check passes: start the application as `chronexa_app` and allow traffic. Otherwise keep it closed, correct the privileges and repeat step 5.

Verification with the production runtime role: **not confirmed yet**. Record the date and result here when it is done. Deploying does not release Finance for use: finding M1 ([plans/finance.md](plans/finance.md)) must be resolved before live financial operations.

### Migrations 0014 and 0015 in the development database

Applied (user, 2026-12-19). Neither file may be edited any more; a correction is a new additive migration.

- **History:** 16 records, 0000–0015. The hashes of 0014 (`472b3ca998feae2737aca2c63b3623038dded0155f3a9c2441f0700771c7c7e6`) and 0015 (`b09de552389b380babe41539ee8e419c34a10222f36d7488508a8eb931142b4b`) match the files. The known 0008 mismatch is unchanged. An earlier check on the same day found 14 records, without 0014.
- **Tables:** all nine of 0014 and all six of 0015 exist.
- **Tags enums:** `tag_status`, `tag_commission_kind`, `tag_commission_cause`.
- **Tags triggers:** all 18 exist and are enabled (`tgenabled = 'O'`), with the names in the migration. The triggers of 0014 were not listed separately.
- **Role:** of `chronexa`, `chronexa_app` and `chronexa_owner`, only `chronexa` exists, and it owns the tables checked. An owner needs no grants, so `runtime-privileges.sql` is not needed there; it would also fail, because `chronexa_app` does not exist. This database therefore proves nothing about the production privileges: step 5 above stays open.
- **Backup:** `chronexa-before-finance-tags-20261219-161107.dump` (267K) exists, and so does a restore database created five seconds later (`chronexa_restore_20261219_161112`). No result of the restore itself (errors, row counts, history) was supplied, so a successful restore is **not confirmed**.

### Finance lock order

Writes: actor (`lockActor`) → client `FOR SHARE` → project `FOR SHARE` (re-read in scope) → `project_finance` `FOR UPDATE` (serialises the project's finance writes, so overpayment checks and confirmation tokens see every committed record) → the original record `FOR UPDATE` (a refund correction: the payment, then the refund) → task, reference items and currencies `FOR SHARE` → insert/update → guards re-take client → project `FOR SHARE`, then `project_pricing` `FOR SHARE` or the refunded payment `FOR UPDATE`. Pricing through Finance additionally locks `project_pricing` `FOR UPDATE` after `project_finance`. Projects' archive and status changes lock the project `FOR UPDATE` after the client, so they wait for (or are waited on by) a finance write. Deadlocks and serialisation failures roll one side back whole and are reported as retryable conflicts; **the order is not claimed deadlock-free**. Reads (project summary) use one REPEATABLE READ read-only transaction, including the time pages.

A Projects pricing change that changes the currency writes `project_finance` (clearing the contract USD rate) after `project_pricing`, the reverse of Finance. The two cannot cross: Projects holds the project `FOR UPDATE`, Finance `FOR SHARE`. The order also matters for the pricing guard, which accepts a change once `project_finance` was written in the transaction: clearing first would bypass it.

Salaries and costs (Batch 2) use no `project_finance` lock:

- Salary writes: actor → the employee's row `FOR NO KEY UPDATE` → the period `FOR UPDATE`.
- Cost synchronisation: actor → clients, then projects `FOR SHARE` (archived ones skipped) → time entries `FOR SHARE` (id order) → their employees `FOR SHARE` (id order) → insert (`ON CONFLICT DO NOTHING`, so parallel runs leave one snapshot).
- Cost recalculation: actor → clients, then projects `FOR SHARE` → time entries `FOR NO KEY UPDATE` (recalculations of the same time run one by one) → employees `FOR SHARE` → supersede, insert.

Each synchronised page that added snapshots also writes one `audit_log` row (`finance_cost_sync`; its entity id is made per request and names no table row) in the same transaction.

So a snapshot sees a time entry version and a salary change whole or not at all. Entries are locked before employees, as in Timesheets. READ COMMITTED, no savepoints; also **not claimed deadlock-free**. Reports use one REPEATABLE READ read-only transaction each.

## Tags and commissions (migration 0015)

Status (2026-12-19): **covered by the automated tests the user ran; applied to the development database with a matching SHA-256; not deployed to production** (see "Migrations 0014 and 0015 in the development database"). The user generated `db/migrations/0015_tags.sql` (journal idx 15, `meta/0015_snapshot.json`). The generated part holds only the enums `tag_status`, `tag_commission_kind` and `tag_commission_cause` and the six tables below; no existing table changes. The guards follow below the `-- guards` marker (13 functions, 18 triggers). The Drizzle schema is `server/modules/tags/schema.ts`. Migrations 0000–0014 and their snapshots are unchanged. Tests apply 0015 to `chronexa_test` automatically. It is applied, so it must not be edited.

Types: USD amounts are `numeric(19,4)` holding whole cents (checked). Dates are company dates.

- `tag`: `project_id`, `task_id` (composite foreign key: a task of the same project), `customer_email` (lower case), `zoho_application_id` (category pinned), `status`, `requested_on`, `status_date`, `status_reason`, `notes`, `client_request_id`, `request_hash`, `version`. Unique: Tagged per email and application (`tag_customer_tagged_uq`); Pending per project, email and application (`tag_project_pending_uq`); request per creator (`tag_request_uq`).
- `tag_status_change`: append-only history with the effective date and the recorded time.
- `tag_developer`: the selected developers (an association; the only table with deletes).
- `tag_commission_rule`: rates. No application = global default; no amount = retired from that date. Unique active row per application (null-safe) and date.
- `tag_commission`: the ledger. `kind` (`commission`, `reversal`), `cause` (`tagged`, `corrected`, `undone`, `disassociated`), `rule_id` and `amount` (the rate snapshot), `entry_date`, `reverses_id` and `replaces_id` (each unique).
- `tag_commission_share`: one amount per developer and ledger row.

Guards (messages mirrored in `TAG_DB_MESSAGES`, compared with the migration text by `tags/tests/database.test.ts`):

- No DELETE (except `tag_developer`) and no TRUNCATE. READ COMMITTED only for writes of tags, developers, rates and commissions. Versions start at 1 and increase by one.
- `tag`: starts pending; project and creation details never change; customer, application and request date change only while pending; only the approved status changes, with reasons and consistent dates; nothing in the future; archived client or project read-only.
- `tag_status_change`: written only by a `SECURITY DEFINER` trigger (fixed `search_path`); the runtime role has no INSERT on it.
- `tag_commission_rule`: immutable except one final void.
- `tag_commission`: insert-only, under the tag's row lock. A commission needs a Tagged record, its date, the amount of its rate and the rate in force on that date (`chronexa_tag_rule_on`; a replacement may keep the replaced commission's rate), and no other commission in force. A reversal is the exact negative of a commission of the same tag, dated by its cause.
- `tag_commission_share`: insert-only, in the transaction that wrote the ledger row. Each developer is eligible (`chronexa_lock_task_member`, 0009) or shared the commission being replaced.
- At commit (deferred): shares are the exact equal split; a reversal mirrors the shares; a tag is Tagged exactly while it has one commission in force, with the same date and the same developers; every corrected commission has its replacement.
- A pending tag whose commission is not yet reversed cannot be changed, so one transaction cannot move a commission to another customer, application or date through Pending.

Runtime privileges: `SELECT, INSERT, UPDATE` on `tag` and `tag_commission_rule`; `SELECT, INSERT, DELETE` on `tag_developer`; `SELECT, INSERT` on `tag_commission` and `tag_commission_share`; `SELECT` on `tag_status_change`. Re-run `runtime-privileges.sql` after the migration, not before it: the tables must exist (see "Deploying migrations 0014 and 0015"). No existing module touches these tables, so only Tags is affected in between.

### Tags lock order

Actor (`lockActor`) → client `FOR SHARE` → project `FOR SHARE` (owner, team and archive changes take it `FOR UPDATE`) → tag `FOR UPDATE` → the developers' employee rows `FOR SHARE` (id order) → application or rate `FOR SHARE` → writes. The guards take the same locks again in the same order. No savepoints: the same-transaction check of shares uses `xmin`. **Not claimed deadlock-free**; a deadlock becomes a retryable conflict. Two taggings of the same customer wait on the unique index, and the second is refused. Lists, details and reports read one REPEATABLE READ snapshot.

## Client portal foundation (migration 0016)

Phase 13.1: tables, guards, permissions and grants only. Phase 13.2 uses `portal_identity`, `portal_access` and `portal_rate_limit` from staff services and adds no migration; Phase 13.3 (login) uses the other two tables and adds no migration either; Phase 13.4 (client pages) only reads. `db/migrations/0016_client_portal_foundation.sql` (journal idx 16). Schema: `server/modules/portal/schema.ts`. Above the `-- guards` marker the file is generated; one statement (`client_contact_client_id_uq`) was moved up by hand, because drizzle-kit placed it after the foreign key that needs it.

| Table                | Holds                                                                 | Main rules                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `portal_identity`    | One row per portal email, unrelated to staff accounts                 | Email unique, lower case, trimmed, never changes. Never deleted                                                                                                                                                    |
| `portal_access`      | One identity's access to one client, with status and activation email | Unique per identity and client; a linked contact must belong to the same client (composite foreign key); status and times agree; `version` ≥ 1. Never deleted or moved; a removed record can only be granted again |
| `portal_login_token` | SHA-256 hash of a magic-link token                                    | At most 60 minutes; one open token per identity; consumed once, only while unexpired and not revoked                                                                                                               |
| `portal_session`     | SHA-256 hash of a portal session token                                | At most 60 minutes, never extended                                                                                                                                                                                 |
| `portal_rate_limit`  | Counters per key and window                                           | Keys never contain `@` (emails are stored as an HMAC). Separate from Better Auth's `rate_limit`, which prunes rows after its own shorter windows                                                                   |

- **An expired unused token still counts as open**, because an index cannot compare with the current time. Issuing a link must first revoke the identity's open token.
- **Expiry uses the database clock:** write `expires_at` as `now() + interval`, not from the application clock, or a small clock difference breaks the 60-minute check.
- **Tokens and sessions** can only be closed (`consumed_at`, `revoked_at`), never re-keyed, re-targeted, extended or reopened. Expired rows, and expired counters, may be deleted: the services prune them when they write; there is no job.
- **Foreign keys:** RESTRICT, except `portal_access.granted_by` (SET NULL when the staff account is deleted).

Changes to existing tables:

- `client.portal_enabled`, default false. Archiving a client switches it off in the database; restoring leaves it off and cannot switch it on. Access records are kept; while the client is archived they can only be deactivated or removed.
- `project.visibility` (`record_visibility`), default `internal`. An archived project is still read-only, with one exception: `client_visible` → `internal`.
- Tasks and milestones of a completed or cancelled (not archived) project are still read-only, with one exception: their `visibility`, in both directions.
- Both exceptions (`chronexa_visibility_only_change`) need `version` + 1 and allow only `updated_by` and `updated_at` besides; any other difference is refused. An archived client refuses everything, and an archived project's tasks and milestones stay fully read-only. The database cannot see permissions: the services check them (Phase 13.2).

The functions `chronexa_client_guard`, `chronexa_project_guard`, `chronexa_task_guard` and `chronexa_milestone_guard` are replaced with their earlier bodies plus these additions. The triggers and their order are unchanged.

Runtime privileges: `SELECT, INSERT, UPDATE` on `portal_identity` and `portal_access`; also `DELETE` on `portal_login_token`, `portal_session` and `portal_rate_limit`. Re-run `runtime-privileges.sql` after the migration, not before it. Deploy the migration before the application: the new code selects the new columns.

### Portal lock order

Module settings → client → `portal_access` → `portal_identity` (id order, `FOR UPDATE`) → tokens and sessions. The access guard takes the client `FOR SHARE` again, so services must lock the client before an access record. A login locks module settings, its clients and its access records `FOR SHARE` and then the identity `FOR UPDATE`, and reads each value again after its lock. Switching the module off holds every `module_setting` row `FOR UPDATE`, which each login needs first, so it needs no identity locks. No lock is held while email is sent.

### Portal cleanup

After each login request the application deletes ended `portal_rate_limit` windows, and tokens and sessions that expired more than 30 days ago (at most 500 rows per table, skipping locked rows). The 30 days are an owner decision of 2026-12-20 (`RETENTION_DAYS` in `server/modules/portal/login-service.ts`). They count from the expiry, also for used or revoked rows, and nothing unexpired is deleted. Cleanup runs only with a login request, so rows may stay longer while nobody signs in. Identities, access records and the audit log are never deleted.

## Client notes of tasks (migration 0017)

Phase 13.4.2. Written by hand; **application to the development database not confirmed, not deployed** (`db/migrations/0017_task_client_notes.sql`, journal idx 17, `meta/0017_snapshot.json` equals 0016 plus this column and check). It adds `task.client_notes` (text, nullable, no default) and `task_client_notes_length_ck` (at most 10,000 characters). Subtasks are rows of the same table, so they have it too. Same design as `project.client_notes`.

- No existing row, description, visibility, role or permission is changed, and no function is replaced. `chronexa_task_guard` already covers the column: `chronexa_visibility_only_change` compares every column, so notes cannot change in a completed or cancelled project, and archived ones refuse everything.
- Table-level runtime privileges cover the new column.
- **Apply it before starting the new code**, which selects the column on every task page. To undo it, write a new migration.

### Deploying migrations 0016 and 0017

The rules under "Deploying migrations 0014 and 0015" apply. `pnpm db:migrate` runs every pending migration in one transaction, so a server that has none of the four gets all of them at once. The current `runtime-privileges.sql` names the portal tables: run it once, after 0017.

1. Back up the database and check that the backup can be restored. Stop the application.
2. As `chronexa_owner`: `pnpm db:migrate`, then `psql "$DATABASE_MIGRATION_URL" -v ON_ERROR_STOP=1 -f db/provisioning/runtime-privileges.sql`.
3. Connect with the production `DATABASE_URL` (`chronexa_app`) and check the portal privileges. Must return no rows:

   ```sql
   SELECT t FROM unnest(ARRAY['portal_identity', 'portal_access', 'portal_login_token',
     'portal_session', 'portal_rate_limit']) AS t
    WHERE NOT has_table_privilege(t, 'SELECT')
       OR NOT has_table_privilege(t, 'INSERT')
       OR NOT has_table_privilege(t, 'UPDATE')
       OR has_table_privilege(t, 'DELETE') = (t IN ('portal_identity', 'portal_access'))
       OR has_table_privilege(t, 'TRUNCATE');
   ```

   Then the role check (step 5a) and the Finance checks above.

4. Start the new application. The portal is off until someone switches the module on.

**Going back:** switch the Portal module off first; that signs every client out and stops new links, and needs no deployment. The earlier application also runs on the new schema, because 0016 and 0017 only add columns and tables and relax guards. Do not remove the migrations; restore the backup only when the data itself is damaged, because it loses everything since.

## Limits

Triggers do not give complete protection against everyone:

- A **superuser** can bypass every trigger, for example with `SET session_replication_role = replica`, and can change any privilege.
- The **table owner** (`chronexa_owner`) can `ALTER TABLE … DISABLE TRIGGER`, drop triggers, or change the trigger functions. Migrations run as the owner, so a malicious or careless migration can remove these protections. Migrations are reviewed before deployment for this reason.
- Anyone with operating-system or backup access to the database server can change data outside PostgreSQL's controls.

These protections stop application bugs, compromised application credentials and ordinary SQL access through the runtime role. They do not replace restricting who holds the owner and superuser credentials, and they do not replace off-site backups.

Locally, the development and test databases use one superuser role that owns everything. The test cleanup relies on that: it switches to replica mode for one transaction to `TRUNCATE` the test database. Production must never be set up this way.
