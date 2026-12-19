# Timesheets & Time Tracking — plan and decisions

Branch `feat/timesheet-time-tracking`. Plan and decisions D1–D16 approved by the user on 2026-12-18, with the corrections and requirements of the Batch 1 request (recorded below). Confirmed rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) ("Timesheets"); permissions: [PERMISSIONS.md](../PERMISSIONS.md) ("Timesheets"); database: [DATABASE.md](../DATABASE.md) ("Timesheets (migration 0013)").

Working rule: Claude writes code, tests and migration SQL but never runs builds, tests, lint, typecheck, audits, migrations or database commands. Every verification below is **NOT RUN — Awaiting manual execution by the user** until the user reports results.

## Batches and tasks

| Task | Content                                                                                          | Batch | Status (2026-12-18)                                               |
| ---- | ------------------------------------------------------------------------------------------------ | ----- | ----------------------------------------------------------------- |
| TS1  | Decisions, plan, documentation                                                                   | 1     | Written                                                           |
| TS2  | Schema, migration 0013, database guards, runtime privileges, test reset                          | 1     | Written; 0013 generated, guard SQL appended, applied (2026-12-19) |
| TS3  | Registry module, scope SQL, repository and lock helpers, errors, audit redaction, time utilities | 1     | Written                                                           |
| TS4  | Time entry services (create, update, void, move, read, list, warnings, form options), actions    | 1     | Written                                                           |
| TS5  | Planned hours, billing default, roll-ups, reports, activity, Finance read interface, public API  | 1     | Written                                                           |
| TS6  | Timesheets pages and dialogs (searchable, paginated project, task and employee pickers)          | 2     | Written; **not verified** (tests not run)                         |
| TS7  | Project, task and dashboard UI integration, HTTP tests                                           | 2     | Written; **not verified** (tests not run)                         |
| TS8  | Final review and documentation                                                                   | 2     | Source review done; **not verified** (tests not run)              |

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
3. Before applying on the development database: back up, check the restore, inspect and apply 0011 and 0012, then apply 0013 (all three applied as of 2026-12-19), then re-run `runtime-privileges.sql` where `chronexa_app` is used.

Until step 2, every database-backed timesheet test fails (the test database is migrated from scratch).

## Batch 2 (TS6–TS8, 2026-12-18)

All automated verification: **NOT RUN — Awaiting manual execution by the user.** No schema change; migration 0013 and the migration metadata are unchanged.

### Routes

| Route                           | Needs                                          | Content                                                                                                                                                      |
| ------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/timesheets`                   | `timesheets.view` (layout and page)            | My time: the Sunday-first week in company time (previous, this, next week), daily and weekly totals, by-project totals, own entries (server sort and pages). |
| `/timesheets?view=all`          | `timesheets.view`                              | All entries in scope: server filters, sort, pagination and totals.                                                                                           |
| `/timesheets/entries/[entryId]` | `timesheets.view` + record scope (else 404)    | Entry details, sessions and earlier sessions, void status, replacement links, edit / move / void, activity (`view_activity` in scope).                       |
| `/timesheets/reports`           | `timesheets.view`; team reports `view_reports` | My time by day, my week by project, employee summary, team week, project summary and planned vs actual, task summary.                                        |
| `/projects/[id]?tab=time`       | `projects.view` + `timesheets.view`            | Project time: actual, billable, non-billable, planned vs actual, task lines, employees, recent entries, log time, planned hours, billing default, history.   |
| `/tasks/[id]?tab=time`          | `tasks.view` + `timesheets.view`               | Task time: own and subtree (viewer's tree), planned and variance, recent entries, log time, planned hours, history.                                          |
| `/dashboard`                    | `timesheets.view` for the widget               | My time today and this week; team week with `view_reports` at a scope wider than Own; partial totals flagged.                                                |

The `timesheets` segment authorises in its layout before anything streams (no `loading.tsx`; a test keeps every dashboard segment without one). Missing, malformed and out-of-scope entry ids are the same 404.

### Pickers (replace the 500 / 500 / 1,000 caps)

`options-service.ts` now offers `timeEntryFormContext` (today, timezone, billing Edit, the chosen project's default with billing Read, `recordForOthers`, `tasksAvailable`) and four searchable pickers, 20 rows a page with `hasMore` (no total, so nothing hidden is counted): projects (`entry`: visible, not archived, client not archived; `filter`: every visible project), tasks (visible tasks of one visible project; empty without task access), employees (`entry`: yourself, plus with create Assigned in your projects or All the owner, current team members and assignment periods covering the date — the D7 eligibility; `filter`: employees with at least one entry in your view scope), clients (`clients.view`). `timeFilterLabels` names URL filter ids only when the viewer could have picked them; other ids are dropped silently. The browser picker debounces typing, keeps only the latest response, appends "Load more" pages and is remounted when its project changes; a selected label always comes from the server or the picker, never from a lookup of a typed id.

### Rules chosen in Batch 2

- **Entry list filters added:** client (a visible client; matches entries of its _visible_ projects only, so an own historical entry of a hidden project is never tied to a client) and mode. Billing classification filter only with billing Read (unchanged).
- **Form, billing (final policy, unchanged):** without billing Edit nothing billable is sent; on edit the duration fields explain the restriction in one neutral sentence that names no classification, sessions may be corrected when the total stays the same, and the browser blocks a changed duration before the server refuses it. With billing Edit an unchanged allocation is not sent (the server keeps all-billable / non-billable), a split entry whose duration changes needs the billable time entered, and a new entry may keep the project default. Moves never send billable minutes (duration and allocation kept).
- **Idempotency in the browser:** one request id per distinct request body; a retry of the same input reuses it (safe replay), changed input gets a new id. A duplicate warning shows a confirmation.
- **Durations in the browser:** whole hours and minutes fields (no decimals, nothing rounded); session preview with the server's rules (overnight, explicit full day, no overlap inside the entry, at most 24 hours, nothing ending after the company "now").
- **Reports:** "Not set" (missing) is shown differently from 0:00 (zero); planned values marked partial carry a "partial" badge; differences (actual − planned) are shown only when both figures are complete; time on tasks the viewer cannot see is one unnamed amount.
- **Hidden task in the edit form:** shown as "Restricted task"; its id never reaches the browser, and the task is sent only when the user picks another one.
- **Audit labels:** time entry, planned hours and billing default actions now have readable labels in the activity tables and the audit log filter.

### Files (Batch 2)

- Backend: `server/modules/timesheets/{options-service,actions,validation,constants,entry-service,repository}.ts`.
- Pages: `app/(dashboard)/timesheets/{layout,error,page}.tsx`, `timesheets/reports/page.tsx`, `timesheets/entries/[entryId]/page.tsx`; integrations in `projects/[projectId]/page.tsx`, `tasks/[taskId]/page.tsx`, `dashboard/page.tsx`; `config/sidebar.ts`.
- Components: `features/timesheets/components/{async-combobox,entry-form,entry-dialogs,entry-actions,entries-table,entry-filters,report-filters,report-views,planned-hours,time-tabs,time-activity,my-time-widget,timesheets-nav}.tsx`; `features/timesheets/lib/{time,pickers,labels,rows}.ts`; shared `features/shared/components/activity-table.tsx` (optional tab and page keys), `features/access/lib/labels.ts`.
- Tests: `server/modules/timesheets/tests/pickers.test.ts`, `features/timesheets/lib/time.test.ts`, `test/http/timesheets.test.ts`, `test/server-client-boundary.test.ts`.

### Limitations kept (not changed by Batch 2)

- **Not deadlock-free** (DATABASE.md "Timesheets lock order"): (1) a self-service write vs the same employee's deactivation (reproduced by a test); (2) a move between tasks vs a bulk task change (documented, not reproduced). Both roll back whole and are reported as a retryable conflict; the forms keep the input and the same request id, so retrying is safe.
- **Savepoints:** rows written inside a savepoint fail the 0013 `xmin` same-transaction checks (fail closed); the services never use savepoints for time rows.
- The pickers page with OFFSET (20 rows); deep pages of very large lists are slower but stay reachable.
- Planned-hours and billing-default history on the project page are separate paged tables (`ppage`, `bpage`).

### Future Finance requirements (not built)

Finance must read time only through `timeQuantitiesForFinance` (keyset pages of 500, `complete` flag; partial results must never be treated as totals), snapshot cost rates when it calculates, and never expose costs, rates or non-billable time to the client portal (D16).

## Deferred

Finance (cost rates, salary snapshots, entry costs, hourly amounts, profitability, invoicing, billing increments); client portal hour views; CSV/Excel/PDF time exports; timers, attendance and approval workflows; tags and commissions; attachments; meeting requests; notifications and reminders; historical import (Day 13, with a `source` column); REST and MCP read endpoints; calendar view. From earlier modules, still deferred: attachments, recurring tasks, templates, Calendar and Gantt. Staff 2FA remains deferred to production preparation.
