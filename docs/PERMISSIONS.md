# Permissions

How Chronexa decides who can do what, and how a new module adds its own permissions. Read this before adding a page, Server Action, REST handler or MCP tool.

Authentication (Better Auth: users, accounts, sessions) answers _who is this_. Authorization (the tables in this document) answers _what may they do_. The two are separate. A signed-in user with no employee record has no access to staff pages.

## Model

| Table             | Purpose                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role`            | Named set of permissions. `is_protected` marks Super Admin. `is_system` marks the seeded presets. Archived roles have `archived_at` set and are always inactive. `version` is used for optimistic locking.                                              |
| `role_permission` | One row per granted key: `(role_id, permission_key, scope)`. `scope` is `own`, `assigned` or `all` for scoped actions, and null otherwise.                                                                                                              |
| `employee`        | Links a Better Auth `user` to exactly one role. Has `status` (`active` / `inactive`) and `is_protected` (the original administrator).                                                                                                                   |
| `module_setting`  | Company-wide on/off switch per module. If there is no row, the module's default applies.                                                                                                                                                                |
| `audit_log`       | Append-only record of every access change. Triggers reject `UPDATE`, `DELETE` and `TRUNCATE`, and the production runtime role has only `SELECT` and `INSERT`. A superuser or the table owner can still bypass triggers; see [DATABASE.md](DATABASE.md). |

Roles are never physically deleted through the application. Use **Archive**, which can be undone with **Restore**. In production the runtime role has no `DELETE` privilege on `role`.

What the database itself enforces, and the limits of those protections, are described in [DATABASE.md](DATABASE.md).

## Permission keys

- Actions: `<module>.<action>`, for example `roles.edit` or `audit.view`.
- Field groups: `<module>.fields.<group>.read` and `<module>.fields.<group>.edit`. Edit includes read, so only one of the two is ever stored.

Keys are defined in code by the module registry (`server/core/registry/`). The database only stores grants. A stored key whose module is not registered grants nothing. The role editor lists it, and saving the role keeps it unchanged, so the permission applies again if the module is registered again. Duplicating a role copies registered grants only.

## Scopes

| Scope    | Meaning                                                                       |
| -------- | ----------------------------------------------------------------------------- |
| Own      | Records that belong to the user. Each module defines what "own" means.        |
| Assigned | Records assigned to the user, plus their own. Each module defines "assigned". |
| All      | Every record.                                                                 |

All > Assigned > Own. An action lists the scopes it supports; unscoped actions (for example `roles.edit`) have none. Scopes are applied as SQL conditions by `scopeWhere()`, so lists, counts, exports, search, sorting and totals all see the same rows. A module may also declare a `base` scope builder, ANDed with the result at every scope, All included. It is used by records that live inside another module's records and must never be visible outside that module's scope: Tasks uses it for the actor's `projects.view` scope.

Current module definitions:

- `employees.view`: own = the employee's own record.
- `employees.view_activity`: own = the audit history of the employee's own record.
- `audit.view` and `audit.export`: own = entries for actions the signed-in employee performed.

## Current catalogue

| Module                       | Core | Actions                                                                                                                                                                      | Scopes                                      |
| ---------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Roles (`roles`)              | yes  | `view`, `create`, `edit`, `archive`                                                                                                                                          | none                                        |
| Employees (`employees`)      | yes  | `view`, `create`, `update`, `assign_role`, `invite`, `deactivate`, `activate`, `view_activity`                                                                               | `view`, `view_activity`: own, all           |
| Modules (`modules`)          | yes  | `view`, `manage`                                                                                                                                                             | none                                        |
| Audit log (`audit`)          | yes  | `view`, `export`                                                                                                                                                             | own, all                                    |
| System settings (`settings`) | yes  | `view`, `manage`                                                                                                                                                             | none                                        |
| Clients (`clients`)          | no   | `view`, `create`, `update`, `manage_contacts`, `activate`, `deactivate`, `archive`, `restore`, `view_activity`                                                               | `view`, `view_activity`: own, assigned, all |
| Projects (`projects`)        | no   | `view`, `create`, `update`, `manage_assignments`, `change_status`, `cancel`, `reopen`, `archive`, `restore`, `manage_links`, `duplicate`, `manage_statuses`, `view_activity` | `view`, `view_activity`: own, assigned, all |

Every action except `view` requires `<module>.view`, at the same or a wider scope. Clients and Projects define field groups (below). Core modules cannot be disabled; Clients and Projects are optional and enabled by default. Projects depends on Clients: disabling Clients disables Projects.

Employee actions (migration 0004, Employee Management):

| Action          | Allows                                                                                 | Requires         |
| --------------- | -------------------------------------------------------------------------------------- | ---------------- |
| `create`        | Create an employee account; an invitation is always sent, so it also requires `invite` | `view`, `invite` |
| `update`        | Edit name, professional profile and, while the invitation is pending, the work email   | `view`           |
| `assign_role`   | Change an employee's role (unchanged key, so stored grants stay valid)                 | `view`           |
| `invite`        | Resend and cancel invitations                                                          | `view`           |
| `deactivate`    | Set an employee inactive, delete all their sessions and revoke any open invitation     | `view`           |
| `activate`      | Restore a deactivated employee (back to `invited` if they never set a password)        | `view`           |
| `view_activity` | See the audit history of an employee record                                            | `view`           |

No seeded role receives the new actions; Super Admin holds them implicitly. Grant them in Administration → Roles. The escalation rule applies to employee management too: an actor can only create, edit, invite, deactivate or activate an employee whose role grants nothing the actor lacks. Nobody changes the protected account's status or email, and nobody edits or changes the status of their own record through these actions.

Client actions (migration 0005, Client and Company Management):

| Action            | Allows                                                                                                 | Requires |
| ----------------- | ------------------------------------------------------------------------------------------------------ | -------- |
| `view`            | List and open clients in scope                                                                         | —        |
| `create`          | Create a client; the creator becomes the owner. With a primary contact it also needs `manage_contacts` | `view`   |
| `update`          | Edit client details. Changing the owner also needs `view` at **All** scope                             | `view`   |
| `manage_contacts` | Add, edit, make primary, deactivate and reactivate contacts                                            | `view`   |
| `activate`        | Make an inactive client active                                                                         | `view`   |
| `deactivate`      | Make a client inactive (paused; future project creation blocked)                                       | `view`   |
| `archive`         | Archive a client (read-only, hidden from defaults and pickers)                                         | `view`   |
| `restore`         | Restore an archived client; it returns as inactive                                                     | `view`   |
| `view_activity`   | See the audit history of a client in scope                                                             | `view`   |

Client scopes: **Own** = clients whose `owner_user_id` is the employee. **Assigned** = Own plus clients reached through projects (below). **All** = every client. Ownership is an account-management responsibility, not developer assignment. Out-of-scope and missing clients are both reported as not found, on pages and in every service and Server Action, including contacts (always checked through their client) and the client's activity.

Client field groups:

| Group             | Properties                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `internal_notes`  | `internalNotes`                                                                                 |
| `contact_details` | client `phone` and `address`; contact `email` and `phone`; list `primaryContactEmail` / `Phone` |

Without Read, these values are never sent to the browser and are not searched (so results and totals reveal nothing). Internal notes are never searched or sorted for anyone. Sending a protected property without Edit is refused, even when the value is unchanged. Renaming a contact needs Read on `contact_details` (the name is part of the phone-only duplicate rule, so a rename could otherwise reveal whether two hidden numbers match); the job title stays editable with `manage_contacts` alone. Creating a client with a primary contact needs `manage_contacts` and Edit on `contact_details`.

No seeded role receives any Clients action or field permission; Super Admin holds them implicitly. Reference data (countries, marketplaces, contact channels) is managed with `settings.view` / `settings.manage`; client forms read active options without settings permissions.

### Clients reached through projects (migration 0007)

`clients.view` (and `clients.view_activity`) at **Assigned** adds the clients of projects that the employee owns or is currently assigned to, under all of these conditions, evaluated in SQL on every request:

- the project is not archived (any status category counts, including completed and cancelled);
- the assignment is current (removed assignments grant nothing);
- the employee also holds `projects.view`, and its scope includes the project: at **Own** only owned projects count, at **Assigned** or **All** owned and assigned projects count; without `projects.view`, or with the Projects module disabled, nothing is added;
- the employee is active (inactive employees have no access at all; reactivation restores access through assignments that are still current).

The condition is evaluated once, in `clientsReachedThroughProjects()` (`server/modules/projects/scope-sql.ts`); the Projects scope is never evaluated recursively through Clients. It applies everywhere clients appear: list, detail, contacts, counts, search, activity, the global audit log and its CSV export.

Access reached through projects is **read-only**. Every client mutation (update, contacts, activate, deactivate, archive, restore) needs the action permission **and** either ownership of the client or `clients.view` at **All** (`mayManageClient()`); otherwise it is refused as forbidden. The same relationship rule (without `clients.update`) applies to creating or duplicating projects into a client (review M1, 2026-12-16): otherwise an assignee could create an owned project and keep the client after being unassigned.

Project actions (migration 0007, Project Management):

| Action               | Allows                                                                                                                                                                                            | Requires         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `view`               | List, board and open projects in scope                                                                                                                                                            | —                |
| `create`             | Create a project for an active client the employee owns, or any visible active client with `clients.view` at **All**. Clients reached only through project assignments are not enough (review M1) | `view`           |
| `update`             | Edit details, client-visible notes, description, Zoho applications. Changing the owner needs `view` at **All**                                                                                    | `view`           |
| `manage_assignments` | Add and remove team members (current assignments)                                                                                                                                                 | `view`           |
| `change_status`      | Move between statuses, complete, correct the completion date                                                                                                                                      | `view`           |
| `cancel`             | Move to a cancelled status                                                                                                                                                                        | `change_status`  |
| `reopen`             | Move a completed or cancelled project back to an open or on-hold status (client must be active)                                                                                                   | `change_status`  |
| `archive`            | Archive a completed or cancelled project (read-only, hidden from defaults and the board)                                                                                                          | `view`           |
| `restore`            | Restore an archived project                                                                                                                                                                       | `view`           |
| `manage_links`       | Add, edit and remove links                                                                                                                                                                        | `view`           |
| `duplicate`          | Duplicate a visible project (also needs `create`)                                                                                                                                                 | `view`, `create` |
| `manage_statuses`    | Administer project statuses (Administration → Project statuses)                                                                                                                                   | `view`           |
| `view_activity`      | See the audit history of a project in scope (checked against the project with both `view` and `view_activity`)                                                                                    | `view`           |

Project scopes: **Own** = projects whose `owner_user_id` is the employee. **Assigned** = Own plus projects with a current assignment of the employee. **All** = every project. Out-of-scope and missing projects are both not found, everywhere (pages, services, Server Actions, links, assignments, activity).

Project field groups:

| Group            | Properties                                                                          |
| ---------------- | ----------------------------------------------------------------------------------- |
| `internal_notes` | `internalNotes`, `cancellationReason`                                               |
| `pricing`        | `pricing`, `pricingModel`, `currencyCode`, `agreedAmount`, `hourlyRate` (financial) |

Without Read, these values are never selected for the browser (pricing is not even queried) and are removed from project activity, the global audit log and CSV. Writing them (create, update, cancel with a reason, set pricing, duplicate with internal notes or pricing) needs Edit. Descriptions and client-visible notes need no field permission.

Client privacy for project viewers: the project's client (id, name, code, links) is shown only when the viewer can see the client through `clients.view`. Otherwise the DTO has `client: null`, client names and codes are not searched, the client filter and sort treat it as hidden, filter options omit it, and board cards show "Restricted client". Project audit entries store only `clientId`, and it is returned (project activity, global audit list, CSV, older entries included) only to readers whose `clients.view` scope covers that client (review L3; registry `auditRedaction`). Link titles and URLs are never in project audit responses (review L1).

Duplication: the source must be visible; the target client must be active and owned by the employee, or visible with `clients.view` at All (never through project assignments alone); the new project gets a new code, the default status and the employee as owner. Nothing is copied unless selected. Copying internal notes or pricing needs Read and Edit on the field group; links need `manage_links`; team needs `manage_assignments`. Copying description, notes or links to a **different** client needs an explicit confirmation. The new project's audit entry does not name the source.

The employee picker for assignments and owners exposes id and name only. No seeded role receives any Projects action or field permission; Super Admin holds them implicitly.

### Tasks and milestones

Approved on 2026-12-16 (plan: [plans/task-milestone-management.md](plans/task-milestone-management.md)). Registered in T3 (`server/core/registry/modules/tasks.ts`). Services written in T4–T7 (statuses, milestones, tasks, assignees and the ownership consequences in Projects and Employees) and T8–T14 (status changes and the project lifecycle, dependencies, activity, the Tasks UI, reports, comments, bulk operations; tests NOT RUN). The permissions appear in Administration → Roles and Modules.

Module `tasks` ("Tasks & milestones"), optional, enabled by default, depends on `projects` (so disabling Clients or Projects disables it).

| Action                | Allows                                                                                                                      | Requires        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `view`                | List, board and open tasks and milestones in scope                                                                          | —               |
| `create`              | Create tasks and subtasks in visible, open, non-archived projects; the creator becomes the owner                            | `view`          |
| `update`              | Edit name, description, dates, priority, milestone, parent and visibility. Changing the owner also needs `view` at **All**  | `view`          |
| `assign`              | Add and remove task assignees (project owner and team members only)                                                         | `view`          |
| `change_status`       | Move between statuses, complete and reopen                                                                                  | `view`          |
| `cancel`              | Cancel tasks, including the optional cancellation of open subtasks                                                          | `change_status` |
| `manage_dependencies` | Add and remove dependencies                                                                                                 | `view`          |
| `manage_milestones`   | Create, edit, reorder, complete, cancel and reopen milestones                                                               | `view`          |
| `manage_statuses`     | Administer task statuses (Administration → Task statuses)                                                                   | `view`          |
| `comment`             | Add internal comments to visible tasks; edit own comments within 15 minutes; remove own comments (T13, approved 2026-12-17) | `view`          |
| `view_activity`       | See the history of a task or milestone in scope                                                                             | `view`          |

Scopes (`view`, `view_activity`): **Own** = tasks the employee owns. **Assigned** = Own, plus tasks with a current assignment of the employee, plus every task of projects the employee owns or is currently assigned to. **All** = every task. Every scope is intersected with the employee's `projects.view` scope, evaluated in SQL through `ScopeSubject.grantScope("projects.view")` without evaluating the Projects scope builders: a task in a project outside that scope is never visible, and without `projects.view` no task is. Milestones are visible to holders of `tasks.view` (any scope) inside visible projects. Out-of-scope and missing tasks and milestones are both not found.

Ownership and assignment: the owner (one per task) defines the Own scope; assignees (zero or more) widen the Assigned scope. Neither grants a permission. Both must be eligible: an active employee who is the project owner or a current project team member. Adding an assignee to the project team at the same time also needs `projects.manage_assignments`.

Consequences of other actions (no task permission needed; audited with a reason; BUSINESS_RULES.md):

- `projects.manage_assignments` (team removal): ends the employee's task assignments in the project and passes their open tasks to the project owner, unless the employee is the project owner.
- `projects.update` (owner change, needs `projects.view` at All): passes the previous owner's open tasks to the new owner unless the previous owner is still on the team.
- `employees.deactivate`: ends the employee's task assignments in non-archived projects and passes their open tasks to each project's active owner. Archived projects are never modified (owners, task owners and assignment history kept). If the employee owns non-archived projects, an active replacement project owner is required; choosing it is a project owner change and also needs `projects.update` and `projects.view` at All (Projects enabled), otherwise the deactivation is refused and nothing changes. The replacement receives those projects and the employee's open tasks in them. The confirmation shows task counts only to actors with `tasks.view` at All.
- Projects whose owner is already inactive: a warning for holders of `projects.view` at All; no task can be created or reopened there until `projects.update` with `projects.view` at All sets an active owner.
- `tasks.change_status` (reopening): passes a reopened task to the active project owner when its owner is no longer eligible.
- `tasks.change_status` (completing) and `tasks.cancel` (with subtasks), approved 2026-12-18: open subtasks at any depth block completion, including subtasks the actor cannot see; refusals give only the visible count and a hidden yes/no flag, never hidden names, ids or exact counts. Cancelling open subtasks together with the task is refused when any affected open subtask is outside the actor's scope; cancelling the task while keeping them open is allowed. No permission requirement changed. Migration 0012 enforces the completion rule in the database at every depth for every caller (not yet applied); it changes no database privilege.
- `projects.change_status` + `projects.cancel` (approved 2026-12-18): cancelling a project cancels its unfinished tasks and milestones without any task permission (also with Tasks disabled). Exact counts in the confirmation and in the completion refusal only for actors whose `tasks.view` (Tasks enabled) covers every open task of the project; otherwise a generic message and an opaque confirmation token (`server/core/confirmation-token.ts`). Permissions are checked again under lock when the confirmation is sent.
- `projects.cancel`: when open tasks or milestones exist, needs an explicit confirmation of their counts and then cancels them in the same transaction; without confirmation nothing changes. Completing a project is refused while open or on-hold tasks or open milestones remain.

Comments (T13): adding, editing and removing need `tasks.comment` (never implied by other task actions; no existing role receives it). Reading needs `tasks.view` on the task. Removing someone else's comment (moderation) needs `tasks.update` and `tasks.view` at **All**. Removal is soft: the text is never returned again and never deleted. Comments of completed, cancelled or archived projects (or archived clients) are read-only; comments on completed or cancelled tasks of an open project are allowed.

Bulk operations (T14, approved 2026-12-17): no permission of their own. A bulk status, priority, assignee or milestone change of up to 100 tasks needs the single-task permission (`change_status`, plus `cancel` for cancelling; `update`; `assign`; `update`), checked for every task under lock; every task must be in scope (one hidden or missing task fails the whole request as not found); every task's version must match the one the user selected (one changed task refuses the whole request); all or nothing. Bulk assignment never adds anyone to a project team and refuses completed or cancelled tasks.

Reports (T12): the dashboard (my open, overdue and due-soon tasks, where "my" means owned or currently assigned; workload per assignee for viewers whose `tasks.view` is not Own, approved 2026-12-18) and the project overview progress count only tasks inside the viewer's scope and never show counts of hidden tasks.

No field groups. Description and comment text is never written to the audit log. The client of a task's project is shown only when the viewer's `clients.view` covers it (as for projects). Audit: `task` and `milestone` entries are limited to the viewer's task scope in the global audit log and CSV, and the `projectId` in their payloads is returned only to readers who can see that project; `parentTaskId`, `predecessorTaskId`, `successorTaskId` and `milestoneId` likewise only to readers who can see that task or milestone (T10). The Activity tabs of a task (`view_activity`, the task inside both the `view` and `view_activity` scopes) and of a milestone (`view_activity`, milestone of a visible project) apply the same redaction. The assignee and owner pickers expose id and name only. No seeded role receives these permissions; Super Admin holds them implicitly.

### Timesheets

Approved on 2026-12-18 (plan: [plans/timesheets.md](plans/timesheets.md), decisions D1–D16). Registered in Batch 1 (`server/core/registry/modules/timesheets.ts`); services written (tests NOT RUN). The permissions appear in Administration → Roles and Modules. **No existing role receives them**; Super Admin holds them implicitly.

Module `timesheets` ("Timesheets"), optional, enabled by default, depends on `projects` (disabling Clients or Projects disables it; disabling Tasks does not).

| Action          | Scopes             | Allows                                                                                                                                                      | Requires |
| --------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `view`          | own, assigned, all | See entries and actual time in scope                                                                                                                        | —        |
| `create`        | own, assigned, all | Record time. Own: for yourself; Assigned: for eligible employees of projects you own or are currently on the team of; All: for any eligible employee        | `view`   |
| `update`        | own, assigned, all | Edit entries in scope: duration, sessions, override, task, date, note. Changing the effective duration or billable minutes also needs billing Edit          | `view`   |
| `void`          | own, assigned, all | Void entries in scope (final, with a reason); with `create`, move them to another project                                                                   | `view`   |
| `plan_hours`    | —                  | Set planned hours of visible projects and tasks — which values depends on the field groups — and, with billing Edit, the project billing default            | `view`   |
| `view_reports`  | —                  | Employee and team summaries, the dashboard team figures and the Finance read interface, always limited to the `view` scope                                  | `view`   |
| `view_activity` | own, assigned, all | History of entries in scope (the entry must be in both the `view` and `view_activity` scopes), of planned hours and of billing defaults of visible projects | `view`   |

| Field group    | Sensitivity | Properties                                                   | Read                       | Edit                                                 |
| -------------- | ----------- | ------------------------------------------------------------ | -------------------------- | ---------------------------------------------------- |
| `billing`      | financial   | `billableMinutes`, `nonBillableMinutes`, `billableByDefault` | See, filter, total         | Set billable minutes; with `plan_hours`, the default |
| `client_hours` | financial   | `proposedMinutes`, `approvedMinutes`                         | See planned values         | With `plan_hours`, set them                          |
| `estimates`    | internal    | `estimatedMinutes`                                           | See estimates and variance | With `plan_hours`, set them                          |

Without Read, these values are never returned (lists, detail, totals, reports, Finance interface), never usable as filters, and removed from activity, the global audit log and its CSV. Refusals never contain values.

Finance interface (`timeQuantitiesForFinance`, changed 2026-12-19 for Finance Batch 1): needs `view_reports` and `view` at All; without billing Read it returns actual minutes with billable and non-billable minutes as `null` (it used to refuse), so developer costs never need billing Read while hourly revenue does. Its `complete` flag is true for a whole visible project (or with `projects.view` All); hidden projects are never returned.

Scopes: **Own** = the employee's entries. **Assigned** = Own, plus entries of projects the employee owns or is currently on the team of. **All** = every entry. **Base, at every scope:** the entry's project must be inside the employee's `projects.view` scope (evaluated in SQL through `ScopeSubject.grantScope("projects.view")`), **or** the entry is the employee's own. The second part is the narrow historical read exception: it never allows a write (writes always lock and re-read the project inside `projects.view`), never planned hours, billing defaults, project or task reports, filters or activity, and never returns the hidden project's, task's or client's name, id or code ("Restricted project" / "Restricted task"). Task details additionally need `tasks.view` on the task with Tasks enabled; without it the task is restricted. Out-of-scope and missing entries are the same not-found.

Planned hours and the billing default have no own-entry exception: reading needs `timesheets.view` (any scope), the project visible (and the task, for task values) and the field group's Read.

Consequences of other actions: none. Team removal, employee deactivation, project owner changes and task lifecycle changes never modify time entries; entries have no owner to transfer.

Pages (Batch 2, tests NOT RUN): `/timesheets`, `/timesheets/reports` and `/timesheets/entries/[id]` need `timesheets.view` (checked in the segment layout before streaming and again by each page; no sidebar check is relied on). The report choices "Employee summary" and "Team week" appear only with `view_reports`; "Task summary" only with `tasks.view`. The Time tabs of the project and task pages need `timesheets.view` in addition to the page's own permission; "Log time" needs `create` and an unarchived project and client; "Edit planned hours" appears for `plan_hours` with an editable field group; the billing default switch is shown with billing Read and enabled with `plan_hours` + billing Edit. The dashboard shows "My time" with `timesheets.view`, and team time only with `view_reports` at a `view` scope wider than Own. Pickers list only what the viewer may choose: projects in the `projects.view` scope (writable ones for entries), visible tasks of that project, employees eligible for the actor's `create` scope (entries) or with entries in the viewer's `view` scope (filters), and clients in the `clients.view` scope. Hiding a button is never the check: every action re-authorises on the server.

### Finance

Approved on 2026-12-19 with corrections (plan: [plans/finance.md](plans/finance.md), decisions D1–D27). Registered in `server/core/registry/modules/finance.ts`. Implementation and automated verification complete ([PROGRESS.md](PROGRESS.md)). **No existing role receives these permissions**; Super Admin holds them implicitly.

Module `finance` ("Finance"), optional, **disabled by default**, depends on `projects` (Tasks and Timesheets optional). Disabled: every Finance service and action refuses (`MODULE_DISABLED`); Projects pricing and time tracking are unaffected.

| Action                 | Scopes             | Allows                                                                                                                                                       | Requires |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| `view`                 | own, assigned, all | Finance summary and ledger of projects in scope                                                                                                              | —        |
| `record_payments`      | own, assigned, all | Record payments                                                                                                                                              | `view`   |
| `record_refunds`       | own, assigned, all | Record refunds of payments in scope                                                                                                                          | `view`   |
| `correct_transactions` | own, assigned, all | Void records and record corrections (with the record kind's own permission)                                                                                  | `view`   |
| `manage_exemptions`    | own, assigned, all | Waive part or all of a known outstanding balance (with a reason)                                                                                             | `view`   |
| `manage_pricing`       | own, assigned, all | Billing months, contract USD rate, rate periods, task prices; with `projects.update` and Projects pricing Edit, change pricing after financial records exist | `view`   |
| `manage_fees`          | —                  | Add and deactivate fee rules (project/task rules only for projects in the `view` scope)                                                                      | `view`   |
| `manage_currencies`    | —                  | Activate and deactivate currencies (USD always active)                                                                                                       | `view`   |
| `manage_salaries`      | —                  | Salary periods; also needs Salary Edit and `employees.view` All                                                                                              | `view`   |
| `recalculate_costs`    | —                  | Cost synchronisation and recalculation; also needs Costs Edit and the Timesheets Finance interface                                                           | `view`   |
| `view_reports`         | —                  | Finance reports, inside the `view` scope                                                                                                                     | `view`   |
| `view_activity`        | own, assigned, all | History of Finance records of projects in scope                                                                                                              | —        |

| Field group  | Sensitivity | Covers                                                                                                            |
| ------------ | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `revenue`    | financial   | Amounts, rates, credited amounts, contract value, amount due, balances, USD totals, task prices, billable minutes |
| `fees`       | financial   | Actual, calculated and USD fees, rule ids, rule percentages and fixed amounts                                     |
| `costs`      | financial   | Labour cost, cash profit and margin                                                                               |
| `salary`     | personal    | Salary periods and hourly cost                                                                                    |
| `references` | internal    | Transaction references, notes, exemption and void reasons                                                         |

Scopes: **Own** = projects the employee owns; **Assigned** = Own plus projects they are currently on the team of; **All** = every project. Every scope is intersected with `projects.view`; missing and out-of-scope records are the same not-found. Writes need Edit of every group they touch (a payment: revenue and fees; references only when a reference or note is given; a mandatory exemption or void reason needs no references Edit but is hidden without references Read). Without revenue Read the settlement status is withheld too. Amount due needs Projects pricing Read; hourly amounts need the Timesheets Finance interface with billing Read; task-based totals are complete only with `tasks.view` All. Warnings (duplicate reference, overpayment) consider only records in the actor's scope and are given only when the actor can know the amount due. Accepted inference (D26): a project with a single developer reveals that developer's cost basis to cost readers. The same holds for a single task and for a report over a narrow date range, so grant Costs Read (and `view_reports`) only to people who may know this.

Batch 2 rules:

- **Salaries:** reading needs `finance.view`, Salary Read and `employees.view` All; writing also `manage_salaries` and Salary Edit. There is no own-salary view (D22).
- **Costs** need Costs Read plus `timesheets.view_reports` and `timesheets.view` All; never billing Read, never Salary Read. **Costs per employee**, and recalculating one employee, also need Salary Read and `employees.view` All.
- **Profit and margins** need revenue, fees and costs all readable and complete; otherwise they are null with reasons. Without revenue Read, net after fees is withheld too.
- **Reports:** client and country figures also need `clients.view` and cover only those clients; outstanding and overpaid filters need revenue and Projects pricing Read. Totals appear only when no record scope hides anything (`companyWide`).

**Fees Read can reveal revenue.** The field groups are separate, but a fee and the percentage of its rule give the payment amount: a fee of 100 under a 10 % rule on the gross means a payment of 1,000. Fees Read shows both, so Revenue None does not keep amounts secret from that person. Recommended configuration:

- grant Fees Read or Edit only together with Revenue Read (recording payments and refunds needs Edit of both anyway);
- someone who must not know revenue gets neither group, and so no access to the fee rules page;
- this is not enforced: check both groups whenever a role with Finance access is created or changed.

Pages (Batch 3). Every page needs `finance.view`; opening one by its address without the rest is refused (`/forbidden`):

| Page                             | Also needs                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `/finance`, `/finance/payments`  | — (figures on the overview: `view_reports`; balances: revenue and pricing Read)   |
| `/finance/reports`               | `view_reports`; each report its own rules above                                   |
| `/finance/fees`                  | Fees Read (changes: `manage_fees` and Fees Edit)                                  |
| `/finance/salaries`              | Salary Read and `employees.view` All (changes: `manage_salaries` and Salary Edit) |
| `/finance/costs`                 | `recalculate_costs`, Costs Edit, Timesheets reports and time at All               |
| `/finance/currencies`            | `manage_currencies`                                                               |
| Finance tab of a project or task | `finance.view` covering the project (task costs and payments: `view_reports`)     |
| Dashboard widget                 | `view_reports` and Read of revenue, fees or costs                                 |

The history of a project's or payment's financial records needs `view_activity` covering the project. A transaction's currency (`currencyCode`) is in the `revenue` group; without it, fees are given in USD only.

Projects pricing (D27): once a project has financial records, its pricing changes only through `changeFinancePricing` (`finance.manage_pricing` + `projects.update` + Projects pricing Edit + Finance revenue Edit), enforced by a database guard; Projects' own pricing edit is refused (`FORBIDDEN`, neutral wording, also while Finance is disabled).

### Tags

Approved on 2026-12-19 with corrections (plan: [plans/zoho-tags-commission.md](plans/zoho-tags-commission.md)). Registered in `server/core/registry/modules/tags.ts`. **Backend and pages completed and tested (user, 2026-12-19).** An HTTP test for permissions revoked during a session, pages and Server Actions, was added after the branch review (NOT RUN). **No existing role receives these permissions**; Super Admin holds them implicitly.

Module `tags` ("Zoho tags"), optional, **disabled by default**, depends on `projects`. Tasks and Finance are optional.

| Action                 | Scopes             | Allows                                                                                      | Requires |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------------------- | -------- |
| `view`                 | own, assigned, all | Tags in scope                                                                               | —        |
| `create`               | assigned, all      | Pending tags in own or team projects (Assigned) or any visible project (All); Customer Edit | `view`   |
| `update`               | assigned, all      | Task and notes; while pending also customer, application, request date and developers       | `view`   |
| `change_status`        | assigned, all      | Every status change. **Records and reverses commissions**                                   | `view`   |
| `correct_commissions`  | assigned, all      | Corrections (Commissions and Developers Edit); with `change_status`, undo a tagging         | `view`   |
| `manage_rules`         | —                  | Add, retire and correct rates (Commissions Edit)                                            | `view`   |
| `view_reports`         | —                  | Tag and commission reports, inside the `view` scope                                         | `view`   |
| `view_activity`        | own, assigned, all | History of tags in scope                                                                    | `view`   |
| `view_own_commissions` | —                  | The employee's own commission shares, nothing else                                          | —        |

| Field group   | Sensitivity | Covers                                                                   |
| ------------- | ----------- | ------------------------------------------------------------------------ |
| `customer`    | personal    | Customer email                                                           |
| `notes`       | internal    | Notes, status, correction and void reasons                               |
| `developers`  | personal    | Selected developers                                                      |
| `commissions` | financial   | Commission amounts, rates, report amounts; shares also need `developers` |

Scopes: **Own** = tags the employee is a selected developer of; **Assigned** = Own plus tags of projects they own or are on the team of; **All** = every tag. Every scope is intersected with `projects.view` and, for a tag linked to a task, with `tasks.view`. Without task access, or with Tasks disabled, task-linked tags are hidden whole, also for Super Admin; tags without a task are not affected.

Rules:

- **`change_status` creates money owed, also to the person who uses it.** Grant it, `correct_commissions` and `manage_rules` only to trusted managers. The user of `change_status` does not need to read amounts.
- **Own commissions** need `view_own_commissions`; `view` alone never opens them. The view keeps shares of projects the employee has left, marked as restricted: date, kind and own amount only.
- A write needs Edit of every field group it sends, also when the value does not change. Changing the application needs Customer Edit too, because it repeats the duplicate check on the customer.
- Filtering or grouping by developer needs Developers Read, by customer Customer Read, by client `clients.view`. Report totals appear only when nothing can be hidden (Tags, Projects and Tasks at All; Clients too for client reports).

Pages (Batch 2, tests NOT RUN). Hiding a button is never the check: every service authorises again.

| Page or part                                          | Needs                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------- |
| `/tags`, `/tags/[tagId]`, project and task Tags tabs  | `view` (the tabs also need the project or task page)                       |
| `/tags/commissions`, dashboard "My commissions"       | `view_own_commissions` only                                                |
| `/tags/reports`                                       | `view_reports`; the commission report also Commissions Read                |
| `/tags/rules`                                         | `view` and Commissions Read; its forms `manage_rules` and Commissions Edit |
| Dashboard "Pending tags"                              | `view`; counts only tags in scope                                          |
| Status history; commission records; activity on a tag | `view`; Commissions Read (shares also Developers Read); `view_activity`    |

### Portal and client visibility (Module 13)

Module `portal` ("Portal"), optional, **disabled by default**, depends on `projects`. Tasks and Timesheets are optional. While it is off, the Portal tab, the client-creation option and every portal service are unavailable. It does not control the visibility and client notes permissions, which belong to Projects and Tasks.

| Permission                          | Allows                                                                         | Requires                  |
| ----------------------------------- | ------------------------------------------------------------------------------ | ------------------------- |
| `portal.view`                       | See the portal access of clients in scope                                      | —                         |
| `portal.manage_access`              | Enable or disable the portal for a client; grant, deactivate and remove access | `portal.view`             |
| `portal.revoke_sessions`            | Sign out a client's portal users                                               | `portal.view`             |
| `projects.manage_visibility`        | Show a project in the portal or hide it, including hiding an archived project  | `projects.view`           |
| `tasks.manage_visibility`           | Show or hide tasks                                                             | `tasks.view`              |
| `tasks.manage_client_notes`         | Write, change and clear the notes clients read on tasks (Phase 13.4.2)         | `tasks.view`              |
| `tasks.manage_milestone_visibility` | Show or hide milestones                                                        | `tasks.manage_milestones` |

No existing role receives them; Super Admin holds them implicitly. Since Phase 13.2 the three visibility permissions are enforced wherever a visibility is written: `projects.update`, `tasks.create`, `tasks.update` and `tasks.manage_milestones` no longer publish or hide anything. **Employees who published tasks or milestones before need the new permissions granted in Administration → Roles.**

`tasks.manage_client_notes` is checked wherever the notes are written (`createTask`, `updateTask`, `setTaskClientNotes`), inside the actor's task scope. It works without `tasks.update`, and `tasks.update` or `tasks.manage_visibility` do not include it. Reading the notes in Chronexa needs only `tasks.view`. No role received it with the update: grant it in Administration → Roles.

Every portal change also needs a client the employee may manage (its owner, or `clients.view` at All) and Read access to contact details. Enabling the portal while creating a client needs `clients.create`, `clients.manage_contacts`, Edit access to contact details and `portal.manage_access`. `portal.revoke_sessions` (action "Sign out" in the Portal tab) works without `portal.manage_access`, only for an address with active access to that client, and signs the person out of their other companies too. Portal clients are not employees and hold no role or permission.

## Seeded roles (migration 0001)

| Role                    | Grants                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Super Admin (protected) | Everything in every enabled module, including modules added later. Stored grants are not used.                                                     |
| Admin                   | `roles.view/create/edit/archive`, `employees.view` (all), `employees.assign_role`, `modules.view/manage`, `audit.view` (all), `audit.export` (all) |
| Manager                 | `roles.view`, `employees.view` (all), `audit.view` (own)                                                                                           |
| Developer               | none                                                                                                                                               |

These are presets. Code never checks role names or keys; it only checks permissions. New modules grant nothing to existing roles. An administrator grants new permissions explicitly.

## Decision order (`authorize()` in `server/core/authz/authorize.ts`)

The check fails closed: anything it cannot positively confirm is denied.

1. Not signed in: `UNAUTHENTICATED`.
2. No employee record, employee inactive, or role inactive or archived: `NO_ACCESS`.
3. Key not registered: `UNKNOWN_PERMISSION`. In development this is also logged.
4. Module or one of its dependencies disabled: `MODULE_DISABLED`. This applies to Super Admin too.
5. Super Admin: allowed at the widest scope.
6. Stored grant with a scope the action allows: allowed at that scope.
7. Every prerequisite (`requires`) must also be granted at the same or a wider scope; otherwise denied.

Access is re-read from the database on every request, so a role or permission change applies to the affected employees on their next request. The HTTP security tests check this for revoked permissions, role changes and deactivation.

## Escalation rules

These are enforced in the services, not only in the UI. Every role and role-assignment change re-reads the acting employee's access inside its own transaction (`lockActor()` in `server/core/authz/actor.ts`). It locks their employee row, role row and the module switches until the change commits. A permission revoked, or a module disabled, after the request started is therefore enforced, and cannot change between the check and the commit.

- No one can grant a permission they do not hold, or a wider scope than their own.
- Permissions of a disabled module cannot be newly granted or widened, even by Super Admin. Grants a role already holds are kept when the role is saved, so disabling a module does not lock the roles that use it. The role editor does not offer a disabled module's permissions.
- No one can edit the role they hold.
- No one can edit, duplicate, archive or deactivate a role that has permissions they do not hold.
- No one can assign a role with permissions they do not hold, or change an employee whose current role has permissions they do not hold.
- The Super Admin role cannot be edited, deactivated or archived. Only the protected account can hold it, and that account cannot be reassigned, deactivated or deleted. Database triggers enforce this too, for every connection that is not a superuser or the table owner ([DATABASE.md](DATABASE.md)).
- Roles with employees cannot be deactivated or archived. Inactive and archived roles cannot be assigned. The database serialises a role change and an assignment to the same role (migration 0002), so neither can slip past the other.
- At least one active administrator always remains. This is checked under an advisory lock.

## Visibility of member counts

How many employees hold a role is employee information. It is shown (roles list, role page, and the message when deactivation or archiving is blocked) only to viewers with `employees.view` at the All scope. Others see roles without counts, and no Members tab.

## Field access

Each field group is None, Read or Edit:

- `maskFields()` removes unreadable properties from returned records. Hidden fields are not returned at all.
- `assertWritableFields()` rejects writes to fields without edit access.
- `assertQueryableFields()` rejects filtering, sorting or totals on fields the user cannot read.

Audit entries are masked using the module that owns the entity type. Masking applies to top-level properties of the before/after payload only.

Clients is the first module with field groups. Its services apply them in every list, detail, search, activity view and write; audit payloads keep protected values at the top level only (never nested), and internal-note text is never written to the audit log (only `internalNotesChanged: true`).

**Record scope in the global audit log.** A module can declare `auditRecordScope` in the registry. Its `recordIds` builder receives the viewer's scope condition and, since T3 of Tasks, the viewer (`ScopeSubject`), for record types whose visibility is not the action's own scope. Milestones use it: a milestone entry is visible to holders of `tasks.view` (any scope) when the milestone's project is inside their `projects.view` scope. Task entries follow the full task scope, project scope included. The CSV export also needs `audit.export`. Task and milestone payloads drop `description` and comment `body`, and keep `projectId` and `clientId` only for readers who can see that project or client. For Clients, entries with `entity_type = 'client'` are visible in Administration → Audit log and its CSV export only for clients the viewer can see through `clients.view`. Without `clients.view` (or with the module disabled) no client entries are shown, whatever the `audit.view` scope. The registry rejects an `auditRecordScope` whose entity type or action does not belong to the module.

## Enforcement rules for all code

- Call services from `server/modules/*`. Services call `authorize()` themselves. Pages, Server Actions, REST handlers and MCP tools are thin adapters over the same services.
- Never rely on hiding a button, the sidebar or the proxy. `contexts/permissions-context.tsx` (`useCan`) is for display only.
- Pages use `requirePagePermission(key)` (redirects to `/forbidden`) or `requireStaffPage()`.
- Server Actions use `runAction()`, which returns an `ActionResult` and never exposes internal errors.
- Every mutation writes an audit entry in the same transaction (`writeAudit`). Secrets are redacted by key name.

## Adding a module

1. Create `server/core/registry/modules/<key>.ts` with `defineModule({...})`: key, label, description, `core`, `defaultEnabled`, optional `dependsOn`, `actions` (each with optional `scopes` and `requires`), optional `fields` (groups with `properties` and `sensitivity`), `scope.own` / `scope.assigned` SQL builders for scoped actions, and `entityTypes` for audit masking.
2. Add it to `APP_MODULES` in `server/core/registry/index.ts`. Registry validation runs at startup and in tests. It rejects bad keys, unknown prerequisites, scoped actions without scope builders and dependency cycles.
3. No migration is needed for the permissions themselves, and no existing role gets them. Grant them in **Administration → Roles**.
4. In the module's services, call `authorize()` and apply `scopeWhere()`, `maskFields()`, `assertWritableFields()` and `assertQueryableFields()`.
5. Add tests using `test/test-registry.ts` as the pattern. Tests run against `chronexa_test` only.

## Audit context

Audit entries record the user agent and, when known, the client IP. The IP comes from `X-Forwarded-For` only when `TRUSTED_PROXY_IPS` lists the trusted reverse proxies. The header is read from the right: entries inside a trusted range are skipped, and the first other address is the client. Anything the client supplied further left is ignored, and a malformed or all-trusted chain gives no IP. Without the setting the IP is not recorded, because Next.js does not expose the connection address to Server Components or Server Actions. Better Auth sessions and sign-in rate limiting use the same rule (`server/core/trusted-proxy.ts`). See `server/core/request-ip.ts` and [SECURITY.md](SECURITY.md).

## Bootstrap

`pnpm access:bootstrap` (local databases only; it refuses `NODE_ENV=production`) finds the user with `SEED_ADMIN_EMAIL` and creates their protected employee record with the Super Admin role. It keeps the user's ID, account and sessions. It is idempotent and audited. Until it has run, nobody can open staff pages.

## Testing

`pnpm test` needs `DATABASE_URL_TEST`, which must name a local database exactly `chronexa_test`. The test database is dropped, recreated and migrated on every run. Before each test it is truncated, after re-checking `current_database()` on the same connection. Because migration 0002 blocks `TRUNCATE`, the cleanup switches that one transaction to replica mode (`SET LOCAL session_replication_role = replica`). That needs the local superuser and is never possible for the production runtime role. The tests never touch the development database.

`pnpm test:http` builds the app and starts it on `127.0.0.1:3100` (`HTTP_TEST_PORT`) against `chronexa_test`, with synthetic users and a random password that is never printed. It refuses to start if the port is already in use. It confirms the server is on the test database by signing in as a user that exists only there. It covers:

- every role's access to every admin page;
- users with no access;
- direct URLs;
- removed demo routes;
- public sign-up;
- tampered, signed-out and re-used sessions;
- permission changes taking effect on the next request.
