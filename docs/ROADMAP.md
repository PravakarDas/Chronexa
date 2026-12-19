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
- Day 5–6 (part 2): Task & Milestone Management on `feat/task-milestone-management`, merged into `main` through PR #7. The user reported (2026-12-18) that the final automated tests passed after the task detail HTTP 500 fix. Migrations 0009–0012 are applied to the development database (user inspection, 2026-12-19). Known limitation kept: a bulk change vs a single move of a selected task can deadlock (rolled back whole, retryable). Deferred: reminder and notification delivery (Day 12); task prices, recurrence, templates, attachments, calendar and Gantt, task duplication, task data exports.
- Day 7: Timesheets & Time Tracking on `feat/timesheet-time-tracking`. Plan and decisions D1–D16 approved on 2026-12-18 ([plans/timesheets.md](plans/timesheets.md); Sunday week start). Batch 1 (TS1–TS5: decisions, schema, registry and scopes, entry services, planned hours, roll-ups, reports, activity, Finance read interface) written; migration 0013 generated with its guard SQL (committed, corrected after the first manual test run; applied to the development database, user inspection 2026-12-19); first manual verification partly passed (2 TypeScript errors and 2 fixture failures, corrected), corrections NOT RUN. The user later reported Batch 1 verified and committed, and 0013 applied. Batch 2 (TS6 pages with searchable, paginated project, task, employee and client pickers; TS7 project, task and dashboard integration with HTTP tests; TS8 source review and documentation) written 2026-12-18; **verification NOT RUN**. Known limitations kept: two documented deadlock patterns (rolled back whole, retryable) and the savepoint limitation of the 0013 same-transaction checks. Staff 2FA remains deferred to production preparation.
- Day 8–9: Finance & Payment Management on `feat/finance-payment-management` ([plans/finance.md](plans/finance.md), D1–D27). **Implementation and automated verification complete (2026-12-19)**: FN1–FN8 and the FN10 review (schema and migration 0014, pricing, fees, ledger, salaries, costs, reports, pages, project, task and dashboard integration); results in [PROGRESS.md](PROGRESS.md). Required before live financial operations: M1 (credit after an exemption) and the deployment sequence for 0014 (**not recorded as applied** in the development database, 2026-12-19) with a check of the actual runtime role ([DATABASE.md](DATABASE.md)). Future improvements: L1–L3 in the plan. Deferred: exports (FN9), task-based base charge, historical as-of outstanding, cost allocation to marketplaces and payment methods, charts.
- Day 10: Zoho Tags & Commission on `feat/zoho-tags-commission` ([plans/zoho-tags-commission.md](plans/zoho-tags-commission.md), D1–D19). Batch 1 (ZT1–ZT8, backend) written on 2026-12-19, **NOT RUN**; migration 0015 generated and completed with its guards, not applied. Batch 2 (Server Actions, pages, tabs, dashboard, HTTP tests) not started.
