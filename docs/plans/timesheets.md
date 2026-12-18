# Timesheets & Time Tracking — plan and decisions

Branch `feat/timesheet-time-tracking`. Plan and decisions D1–D16 approved by the user on 2026-12-18, with the corrections and requirements of the Batch 1 request (recorded below). Confirmed rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) ("Timesheets"); permissions: [PERMISSIONS.md](../PERMISSIONS.md) ("Timesheets"); database: [DATABASE.md](../DATABASE.md) ("Timesheets (migration 0013)").

Working rule: Claude writes code, tests and migration SQL but never runs builds, tests, lint, typecheck, audits, migrations or database commands. Every verification below is **NOT RUN — Awaiting manual execution by the user** until the user reports results.

## Batches and tasks

| Task | Content                                                                                          | Batch | Status (2026-12-18)                                          |
| ---- | ------------------------------------------------------------------------------------------------ | ----- | ------------------------------------------------------------ |
| TS1  | Decisions, plan, documentation                                                                   | 1     | Written                                                      |
| TS2  | Schema, migration 0013, database guards, runtime privileges, test reset                          | 1     | Written; 0013 generated, guard SQL appended; **not applied** |
| TS3  | Registry module, scope SQL, repository and lock helpers, errors, audit redaction, time utilities | 1     | Written                                                      |
| TS4  | Time entry services (create, update, void, move, read, list, warnings, form options), actions    | 1     | Written                                                      |
| TS5  | Planned hours, billing default, roll-ups, reports, activity, Finance read interface, public API  | 1     | Written                                                      |
| TS6  | Timesheets pages and dialogs (searchable, paginated project, task and employee pickers)          | 2     | Not started                                                  |
| TS7  | Project, task and dashboard UI integration, HTTP tests                                           | 2     | Not started                                                  |
| TS8  | Final review and documentation                                                                   | 2     | Not started                                                  |

## Approved decisions

| #   | Decision                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Optional module `timesheets`, enabled by default, depends on Projects (and so on Clients). Task features need Tasks enabled; project-level time works without it.                            |
| D2  | Project-level entries allowed; a task or subtask (any depth) is optional.                                                                                                                    |
| D3  | Override only in sessions mode, with a mandatory reason; the sessions and their sum are kept.                                                                                                |
| D4  | Billable minutes per entry, 0 to the duration (partial splits allowed). New entries take the project billing default (Timesheets setting, billable when unset). Changing needs billing Edit. |
| D5  | Planned roll-up: an explicit value higher in the hierarchy wins; the tasks total is shown next to it; cancelled tasks' own values are left out; unset never becomes zero.                    |
| D6  | Completed and cancelled projects accept time and corrections (warning after the closing date). Archived projects and projects of archived clients are read-only.                             |
| D7  | Eligibility: active and the project owner or a current team member, or an assignment period covering the work date (Asia/Dhaka dates).                                                       |
| D8  | Inactive employees: no new entries; existing ones stay, count, and can be edited and voided by managers in scope. Historical import belongs to the Import module (Day 13).                   |
| D9  | Scopes: Own = own entries; Assigned = Own + entries of projects owned or on the team of; All = every entry; always within `projects.view`, except the employee's own entries (read only).    |
| D10 | Zero and negative refused; 1,440 minutes per entry; future work dates and future session ends refused; no past-date limit; over 24 hours per employee per day is a warning.                  |
| D11 | Week starts on **Sunday** (`COMPANY_WEEK_START_DAY`), company timezone Asia/Dhaka.                                                                                                           |
| D12 | Voiding is final, with a reason; no physical delete; Move = void + linked replacement in one transaction.                                                                                    |
| D13 | Idempotency key per request plus a duplicate warning the user confirms.                                                                                                                      |
| D14 | Decimal hours must convert to whole minutes exactly; only the display is rounded (half up).                                                                                                  |
| D15 | Entry notes are internal, up to 2,000 characters, never written to the audit log as text.                                                                                                    |
| D16 | Future client portal: approved and billable hours only; proposed hours, actual, non-billable, notes and costs never shown.                                                                   |

Also approved: manual entry only (no timer, attendance, approval workflow or QA classification); overlapping work between projects allowed with warnings; whole-minute storage; internal notes never in the portal.

## Corrections in the approval (2026-12-18) and how they are implemented

- **Identical start and end** are refused unless a full-day session (exactly 24 hours) is chosen explicitly (`fullDay`). The plan had treated equal times as overnight; changed.
- **Idempotency** checks the creator, a SHA-256 hash of the normalised input and current visibility before returning an earlier result; a reused id with different input is refused; a concurrent duplicate loses on the unique key and returns the winner's result (`entry-service.ts` `replay`).
- **Historical own-entry exception** is read-only: writes, planned hours, billing settings, project reports, filters and activity all need the project visible; hidden project, task and client references are returned as `null` with "restricted" flags (no names, ids or codes).
- **Tasks disabled:** entries stay visible and counted; their task is shown as restricted; task filters and task changes are refused as not found; other fields can still be corrected and the task link is kept; roll-ups put task time into one "restricted tasks" bucket so project totals still reconcile.
- **Billing protection (final, approved 2026-12-18):** the effective duration of an existing entry changes only with billing Edit, for every classification and for billing None and Read alike (one `FIELD_FORBIDDEN` refusal, no values, so the classification is never revealed). This covers direct durations, session replacements, overrides and mode switches; changes that keep the effective duration stay allowed. With billing Edit, all-billable stays all-billable, none stays none, and a split needs the new billable minutes. Moves keep the exact duration and billable minutes unless someone with billing Edit gives new ones.
- **Warnings** count only entries inside the actor's view scope and carry codes only.
- **Finance readiness:** time quantities only (`timeQuantitiesForFinance`), no money.

## Rules chosen during implementation (to confirm in TS8 if needed)

- **Session work date:** every session starts on the entry's work date (company timezone); a session ending after midnight belongs to the work date it started on.
- **Cancelled tasks in planned roll-ups:** a cancelled task's own value is ignored, but its not cancelled descendants still contribute through it (cancelling a parent may leave open subtasks, which are still planned work). A cancelled subtree with nothing set does not make the total partial.
- **Hidden tasks in roll-ups (revised 2026-12-18):** roll-ups use the viewer's tree: hidden tasks are left out, and a visible subtask of a hidden task is top-level there (as its `parentTaskId` is shown as null). No actual or planned figure follows a link through a hidden task, and no flag reveals hidden tasks (`hiddenTasks` removed). `allTasksVisible` (tasks.view All) tells whether task figures cover every task; hidden-task entries stay in the project's "restricted tasks" amount. The "include subtasks" entry filter follows visible tasks only.
- **Coverage flag:** project and task totals are marked complete only for viewers at timesheets.view All, or Assigned on a project they own or are on the team of; otherwise `complete: false` (partial). Employee, team and dashboard totals and the Finance interface are complete only at timesheets.view All with projects.view All; the Finance result carries `complete` so partial quantities are never taken as full totals.
- **Planned completeness (approved 2026-12-18):** actual and planned completeness are separate. Without tasks.view All, every planned value summed from subtasks is marked `partial` (scope-based; hidden values never count and are never flagged per task); explicit values stand.
- **Clock:** future work dates and session ends are judged against the write transaction's `now()` by the service and by the 0013 guards alike (strict, no tolerance).
- **Project billing default** is changed with `timesheets.plan_hours` plus billing Edit (no separate action).
- **Inactive employees' date corrections** still need an assignment period covering the new date (active not required).
- **Database timezone:** the future-date guard uses `chronexa_company_timezone()` (returns `Asia/Dhaka`); a test keeps it equal to `DEFAULT_COMPANY_TIMEZONE`. Changing the company timezone needs a migration.
- **Isolation:** time entries and sessions are written only in READ COMMITTED (REPEATABLE READ and SERIALIZABLE refused, 0A000).

## Hour types

| Type         | Stored                                          | Calculated                | Edited with                        |
| ------------ | ----------------------------------------------- | ------------------------- | ---------------------------------- |
| Proposed     | `time_budget.proposed_minutes` (nullable)       | Planned roll-up           | `plan_hours` + `client_hours` Edit |
| Approved     | `time_budget.approved_minutes` (nullable)       | Planned roll-up           | `plan_hours` + `client_hours` Edit |
| Estimated    | `time_budget.estimated_minutes` (nullable)      | Planned roll-up           | `plan_hours` + `estimates` Edit    |
| Actual       | `time_entry.duration_minutes` (1–1,440)         | Sum of entries not voided | `create`, `update`                 |
| Billable     | `time_entry.billable_minutes` (0–duration)      | Sum                       | `update` + `billing` Edit          |
| Non-billable | generated `duration_minutes − billable_minutes` | Sum                       | Follows from billable              |

## Files (Batch 1)

- Utilities: `lib/duration.ts` (new), `lib/company-time.ts` (local time ↔ instant, Sunday weeks).
- Module: `server/modules/timesheets/{schema,constants,scope-sql,repository,errors,validation,session-math,entry-service,options-service,budget-service,rollup,report-service,activity-service,public-api,actions}.ts`.
- Registry: `server/core/registry/modules/timesheets.ts`, `server/core/registry/index.ts`.
- Database: `db/index.ts`, `drizzle.config.ts`, `db/provisioning/runtime-privileges.sql`, `db/migrations/0013_timesheets.sql` (generated, then the guard SQL appended), `test/db.ts`.
- Tests: `server/modules/timesheets/tests/*`, `server/core/registry/tests/registry.test.ts`, `server/modules/access/tests/db-hardening.test.ts`.

## Migration 0013 checkpoint

1. The user generates it: `pnpm db:generate --name timesheets` (expected `db/migrations/0013_timesheets.sql`, journal idx 13, `meta/0013_snapshot.json`). The generated diff must contain only the enum `time_entry_mode` and the four tables with their keys, indexes and checks.
2. Claude appends `db/drafts/0013_timesheets_custom.sql` below the generated statements (then deletes the draft).
3. Before applying on the development database: back up, check the restore, inspect and apply 0011 and 0012 (not applied as of 2026-12-18), then apply 0013, then re-run `runtime-privileges.sql` where `chronexa_app` is used.

Until step 2, every database-backed timesheet test fails (the test database is migrated from scratch).

## Deferred

Finance (cost rates, salary snapshots, entry costs, hourly amounts, profitability, invoicing, billing increments); client portal hour views; CSV/Excel/PDF time exports; notifications and reminders; historical import (Day 13, with a `source` column); REST and MCP read endpoints; calendar view. From earlier modules, still deferred: attachments, recurring tasks, templates, Calendar and Gantt. Staff 2FA remains deferred to production preparation.
