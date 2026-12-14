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
