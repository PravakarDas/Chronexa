# 14-day target — phased implementation

Use a checkpoint at end of each phase. Dates are targets, not guarantees. Protect security and correctness before adding features.
| Day | Deliverable | Acceptance gate |
|---|---|---|
| 1 | Starter, local PG, Claude instructions, Docker dev | Login, migrations, lint/type/build baseline recorded |
| 2–3 | Auth, staff 2FA, roles/module registry, employee CRUD, audit | Deny-by-default and scope tests; no public registration |
| 4 | Clients/settings | Client records and membership isolation tests |
| 5–6 | Projects/tasks/milestones, list/Kanban | Assignments, nesting, status, rollups, access tests |
| 7 | Timesheets | Multiple sessions, override, historical edits and rollup tests |
| 8–9 | Finance/payments | Decimal calculations, partial/refund and snapshot tests |
| 10 | Tags/commissions | Equal split/reversal/idempotency tests |
| 11 | Portal/meeting requests | One-use magic links, 60m sessions, cross-client tests, test email |
| 12 | Notifications, reports/exports | Permission-filtered output, reports reconcile |
| 13 | Import, REST/MCP read-only, calendar/Gantt if ready | Dry-run import and API/MCP auth tests |
| 14 | Backup/restore, E2E, security review, local pilot | Restore works, known gaps listed, no live demo accounts |

Defer advanced recurrence, Gantt dependency editing, full webhook management, extensive reports, write MCP tools and UI polish if necessary. Never defer access control or financial tests. Use synthetic data until security review. Do not replace Sheets until verified import and pilot reconciliation. Full production go-live requires separate acceptance.

## Status notes

- Day 2–3: roles, module registry, employee management and audit are done. **Staff 2FA is still pending** (required by BUSINESS_RULES; postponed by agreement).
- Day 4: Client and Company Management implemented and verified on `feat/client-management` (clients, contacts, countries, reference data; 598/598 automated tests, migration 0005 on the development database); see PROGRESS.md. Client portal membership isolation belongs to Day 11.
- Carried to later phases: client welcome email (Day 11, portal).
- Day 5–6 (part 1): Project Management implemented on `feat/project-management` (projects, statuses, assignments, pricing, links, Zoho applications, duplication, list and Kanban; Assigned client scope via projects; no client archive while open projects exist; migrations 0006 and 0007). Verified by the user on 2026-12-16 (752 / 752 automated tests, 7 / 7 browser checks) and committed; migrations 0006 and 0007 applied to the development database. Review corrections M1, L1 and L3 written; L2 waits for migration 0008 (PROGRESS.md). Kanban column caps deferred. Tasks and milestones (nesting, rollups) are the next part of Day 5–6. Deferred: project attachments, templates, calendar and Gantt (Day 13 at the earliest).
- Day 5–6 (part 2): Task & Milestone Management on `feat/task-milestone-management`. Plan and decisions D1–D12 with clarifications C1–C7 approved on 2026-12-16 ([plans/task-milestone-management.md](plans/task-milestone-management.md)). T1–T7 committed; migration 0009 (T2) and 0010 applied. T8–T15 implemented (lifecycle and project integration, dependencies, activity, Tasks UI, reports, comments with migration 0011, bulk operations; comments and bulk approved on 2026-12-17). First verification on 2026-12-18: 17 failures, corrected the same day (PROGRESS.md); **verification of the corrections incomplete**, migration 0011 not yet confirmed applied. Not complete and not production-ready. Deferred: reminder and notification delivery (Day 12); estimates and time, task prices, recurrence, templates, attachments, calendar and Gantt, task duplication, task data exports.
