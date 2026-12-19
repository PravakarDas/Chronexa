# Finance & Payment Management — plan and final decisions

Status (2026-12-19): plan approved with corrections. **Batch 1 (FN1–FN5) completed and verified manually by the user; migration 0014 tested on the test database.** The development database has no record of 0014 (user inspection, 2026-12-19), although it was reported as applied. **Batch 2 backend (FN6, FN7, FN10 source review) and Batch 3 (FN8 pages, integrations, final source review) completed.** **Implementation and automated verification are complete** (run by the user, results in [PROGRESS.md](../PROGRESS.md)). Final review: ready to merge with the limitations listed under "Final review findings". Not confirmed: manual browser testing and verification with the production runtime role. FN9 (exports) is deferred, see "Remaining decisions".

## Batches

| Batch | Tasks    | Content                                                                                                                                                                                                     |
| ----- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | FN1–FN5  | Decisions and docs; schema, guard SQL draft, privileges; registry, scopes, masking, exact maths; pricing extensions and valuation; fees, ledger, refunds, exemptions, corrections, services, actions, tests |
| 2–3   | FN6–FN10 | Salary periods and cost snapshot services; profitability and reports; pages; exports; review                                                                                                                |

## Final decisions

**D1 Module.** One optional module `finance`, disabled by default, depends on Projects only (Tasks and Timesheets optional). No automatic grants: preset roles get nothing. With Finance disabled, Projects pricing and time tracking work unchanged; the database guards on Finance tables still apply.

**D2 Pricing source.** `project_pricing` (Projects, 0007) stays the only contract: model, contract currency, agreed amount (fixed; monthly amount for monthly), base hourly rate. No second pricing system.

**D3 Missing ≠ zero.** Missing values are reported as incomplete with a reason, never as 0. Explicit zero is valid for task prices (and fee percentages / fixed parts). Project-level amounts stay > 0 (0007 constraint unchanged): a project that charges nothing uses the `free` model.

**D4 Hourly.** Charge = Σ billable minutes × rate on the work date ÷ 60, exact, rounded once to the contract currency's minor units. Rates: the `project_pricing.hourly_rate` base, then dated `project_rate_period` rows (`hourly_rate`). Time comes from `timeQuantitiesForFinance` (minutes only); without billing Read or with an incomplete page set the amount is incomplete (`time_restricted`).

**D5 Monthly.** Explicit start month (required) and optional end month in `project_finance`; months inclusive; no proration; amount per month from `monthly_amount` periods (first day of a month) or the base amount. Last billed month: explicit end (never beyond the current month) → closing month of a completed/cancelled project → for a project reopened after the billing months were last confirmed, still the last closing month with `billingReview` until an authorised user saves the settings again → else the current month. A closed project is never extended to today.

**D6 Task-based.** Task prices (`task_price`, one per task, own currency) roll up over the viewer's tree: an explicit price of a non-cancelled task wins over its descendants; an unpriced or cancelled task counts the sum of its children; a cancelled task's own price is excluded, its descendants still count; every non-cancelled priced task counts (completed or not); a missing leaf price makes the total partial; a price in another currency is never combined (partial, `currency_mismatch`). Without `tasks.view` All the total is never complete (`tasks_restricted`) and hidden tasks are never named.

**D7 Project base charge for task-based projects:** deferred (not built).

**D8 FX.** A rate is USD per one unit of the original currency, `numeric(18,12)`, > 0, ≤ 6 integer digits, exactly 1 for USD. Each transaction stores amount and currency, its USD rate, generated `amount_usd = round(amount × rate, 2)`, the contract currency and the amount credited in the contract currency (`settled_amount`: equal to the amount in the contract currency, entered by the user otherwise). Outstanding is computed in the contract currency from settled amounts only; USD cash uses each transaction's own rate.

**D9 Contract valuation.** `project_finance.contract_usd_rate` (versioned, audited) values the contract in USD now; changing it never recalculates history. "FX comparison" = net USD cash − net settled × current contract rate: a comparison, not an accounting gain or loss.

**D10 Fees.** Marketplace and processing fees are separate. Marketplace basis: gross (enforced). Processing basis per rule: gross or after the actual marketplace fee. Percentage, fixed or both; computed exactly, rounded once to the payment currency's minor units, capped at the basis. Each payment stores the actual fee (rule result unless corrected before recording), the calculated amount and the rule id (rules are immutable: deactivate and add, so the id is the snapshot). Rule changes never touch recorded fees. A fixed part in another currency is never converted: the fee must be entered manually (documented manual workflow).

**D11 Fee hierarchy and allocation.** Precedence: task rule > project rule > marketplace/method rule > global rule; at one level a rule naming the marketplace/method beats one that does not; then the latest `effective_from` ≤ payment date. Null-safe unique index over all dimensions + date + kind among active rules makes ties impossible. Allocation (smallest model): a payment may name one task (optional `task_id`), which selects task overrides; a payment covering several tasks is recorded as separate payments or left unallocated (project/default rules). Never auto-distributed; refunds keep their payment's task.

**D12 Refunds.** Separate records referencing one payment. Returned fees entered manually, default 0. Same project, same currency and contract currency and task as the payment; payment active; date not before the payment; totals of active refunds ≤ the payment's amount, settled amount and each fee (service check under the payment lock plus a deferred database check at commit).

**D13 Immutability and corrections.** No physical deletes, no edits. A correction is a final void (with a reason) plus a linked replacement inserted in the same transaction: same kind and project (a refund: same payment), version 1, not voided, one replacement per original (unique), no cycles. A payment with active refunds cannot be voided. Any failure rolls back everything, audit included.

**D14 Idempotency and warnings.** Every ledger write carries a request id; `(created_by, client_request_id)` is unique and a SHA-256 request hash detects reuse with other values (refused). A replay returns the earlier result only while it is visible to the creator. Duplicate references (same method, case-insensitive, active payments) and overpayments are warnings, never constraints; they consider only records in the actor's scope and need an opaque confirmation token bound to the request hash and the project's ledger state.

**D15 Statuses.** Lifecycle (Projects) is separate from settlement: `not_set`, `not_billable`, `unpaid`, `partially_paid`, `paid`, `overpaid`, `exempted`; refund information (`hasRefunds`, refunded total) is separate. Outstanding = amount due + refunded − settled − exempted (contract currency). A fully refunded project is unpaid again. Overpaid shows the credit.

**D16 Exemptions.** Explicit records (`manage_exemptions`) with a mandatory reason, in the contract currency, never above the known, complete outstanding balance (so never a credit). Partial: less than the outstanding; full: equal (status `exempted` when nothing is outstanding and net settled < due).

**D17 Cancelled / completed / archived.** Cancelled projects keep their balance (never zeroed), history, late payments, refunds and exemptions; contract value stays distinct from the final settlement. Completed projects take payments. Archived projects and projects of archived clients are read-only (services and guards).

**D18 Non-billable models.** Free, internal and non-billable projects take no new payments unless pricing is changed through Finance; refunds and corrections of existing records stay possible.

**D19 Salaries.** `employee_cost_rate`: monthly salary, currency, standard monthly minutes, manual USD rate, effective date, immutable (void + replacement of the same employee). Services in Batch 2.

**D20 Costs.** Actual duration (not billable minutes). Zero salary is explicit; a missing period is unknown. Persistent snapshots `time_entry_cost` per (time entry, version) — see "Cost snapshots" below. Never auto-repriced; explicit recalculation (`finance_cost_recalculation`) needs `recalculate_costs`, a reason, a date range and audit.

**D21 Cost access.** Aggregated costs do not need salary Read; salary values need salary Read (personal). Costs need actual-duration access, not billing Read; hourly revenue needs billing Read.

**D22 Own salary.** No own-salary view.

**D23 Metrics (labels).** Contract value; calculated charges (amount due); gross payments; refunds; net before fees; net marketplace fees; net processing fees; net cash after fees; developer costs; outstanding; credit; exemptions; cash profit = gross − refunds − net marketplace fees − net processing fees − costs (fees once); "contract minus costs (not final)". Margins use the matching base. No profit when any input is missing, stale, incomplete or restricted. No revenue recognition.

**D24 Report dates (Batch 2).** Payments, refunds, fees by transaction date; costs by work date; outstanding is "current" (as-of outstanding only where it can be reproduced from dated records); completed contract values grouped by completion date (labelled), open projects separate; monthly cash profit labelled as an estimate; no cost allocation to marketplaces or methods.

**D25 Currencies.** ISO list and utilities from `lib/currency.ts` (not duplicated). `finance_currency` stores the active set; USD seeded and always active; inactive currencies stay readable but are not offered for new records.

**D26 Permissions.** Scopes own/assigned/all, always intersected with `projects.view`. Field groups: revenue, fees, costs, salary (personal), references (references, notes, reasons). Writes need Edit of every group they touch. Profit only when every input is readable and complete. Single-developer inference (a project's cost with one developer reveals the cost basis) is accepted and documented.

**D27 Projects pricing integrity.** Before any financial record a project's pricing is edited in Projects as before. Once a record exists (any ledger record, rate period or task price amount, voided included), a database guard refuses every pricing write that is not in a transaction that also wrote the project's `project_finance` row — only Finance's `changeFinancePricing` does (needs `finance.manage_pricing`, `projects.update`, Projects pricing Edit and Finance revenue Edit). The contract currency never changes while active records use another currency (refused, also through Finance). Model changes after history are allowed only through Finance and are audited.

## Corrections applied versus the original plan

- Option A (compute costs on read) replaced by persistent cost snapshots (D20).
- Fee overrides per task no longer deferred: single optional task allocation (D11).
- Pricing writes after history: database guard + Finance-only path (D27) instead of a convention.
- Exemptions defined (partial/full, no credits) instead of a free "adjustment".
- Monthly reopen handling (`billingReview`) instead of extending to today.
- The Timesheets Finance interface no longer needs billing Read: it returns `null` billable minutes without it (actual minutes still need `view_reports`, `view` All or the visible project), so costs never need billing Read.

## Cost snapshots (schema in 0014; services in Batch 2)

- `time_entry_cost(time_entry_id, entry_version, user_id, project_id, task_id, work_date, duration_minutes, cost_rate_id, cost_usd numeric(28,10), recalculation_id, superseded_at, superseded_by_recalculation_id)`; one current snapshot per (entry, version).
- States: **current** (snapshot for the entry's current version); **pending/missing** (no snapshot for the current version); **stale** (only older versions); **unknown** (no salary period: `cost_rate_id` and `cost_usd` null). Reports treat missing, stale and unknown as incomplete; never shown as current.
- Sync: an explicit Finance action (no background worker, no savepoints) reads `timeQuantitiesForFinance` pages (entry id and version) and inserts missing snapshots in READ COMMITTED transactions. A new version keeps the previous basis (`cost_rate_id`) unless the work date changed; voided entries are excluded; moves keep the basis and never double count (needs the replacement link from the Timesheets interface — Batch 2 change).
- The database recomputes `cost_usd = round(duration × salary × usd_rate ÷ monthly_minutes, 10)` and checks the entry's user, project and version and the rate's employee, void state and effective date.
- Recalculation: an immutable `finance_cost_recalculation` record (range, optional employee, reason) supersedes snapshots in range and inserts new ones.
- Finance disabled: no sync runs; entries created meanwhile are simply missing until the next sync. Pre-existing entries are synced the same way.

### As built (Batch 2)

- **Salary periods** (`salary-service.ts`): add, correct, void, list. A correction voids the period and then adds the corrected one in the same transaction. `replaced_by_id` stays empty: 0014 accepts it only for a row that already exists, while the unique index allows one active period per start date, so a same-date replacement cannot be linked that way. The link is `replacesId` in the audit entry.
- **Sync** (`syncCosts`): one project or a date range; one transaction per page of 500 entries, at most 20 pages a call (`nextAfter` continues). It needs `finance.recalculate_costs` and Costs Edit, as no separate permission was approved. Timesheets never calls Finance, so a time change never fails or waits because of costs. The rows carry `created_by` and `created_at`. Since Batch 3 each page that added something writes one audit event in its own transaction (`finance.costs_synchronised`: project or range and counts, no values; the pages of one request share the entity id).
- **Basis of a new snapshot:** the period of the latest snapshot (or of the entry it was moved from) while the work date is the same and the period is active; else the period in force on the work date; else unknown. An unknown snapshot is resolved by a recalculation, or by the next edit of the entry.
- **Recalculation** (`recalculateCosts`): one transaction, at most 366 days and 20,000 entries; supersedes only what differs, adds what is missing and writes nothing when nothing differs. Archived projects and clients are skipped and reported (`skippedArchived`). Choosing one employee needs Salary Read.
- **Reports** (`report-service.ts`): `cashReport` (month, year, project, client, country, marketplace, payment method), `projectReport` (whole-life figures; outstanding or overpaid filter), `taskReport` (own and subtree), `employeeCostReport` (Salary Read), `contractReport` (completed by month, open now). Totals only when no record scope hides anything.

### As built (Batch 3)

- **Pages** (`app/(dashboard)/finance`): overview, payments and payment details, reports, fee rules, salaries, costs, currencies. The layout requires `finance.view`; each page also checks its own section (`financeSections`). No `loading.tsx`: refusals are decided before anything is streamed.
- **Integrations:** Finance tab on projects and tasks, dashboard widget for the current month, sidebar item. Pricing is edited with the Projects form through `changeFinancePricing`: `project_pricing` stays the only contract.
- **Display:** a removed property is "Restricted", null is "Not available" with its reasons; neither is ever shown as 0. Contract figures and cash are separate sections. Amounts are formatted from decimal strings, never through a float. Tables only, no charts.
- **New reads:** `balanceReport` (balances now per contract currency; projects with an unknown balance are left out and announced; at most 2,000 projects), `getTaskPrice`, `listFinanceActivity`, pickers and names (`options-service.ts`).
- **Corrections to Batches 1–2:** a new contract currency, set in Finance or in Projects (Finance enabled or not), clears the contract USD rate; a rate cannot be saved before the pricing and names its currency; synchronisation leaves archived projects and clients as they are (D17, `skippedArchived`); `currencyCode` belongs to the revenue field group; the fee preview uses an entered marketplace fee.

## Lock order and transactions

Writes: actor (`lockActor`) → client `FOR SHARE` → project `FOR SHARE` (re-read in scope; archived refused) → `project_finance` `FOR UPDATE` (per-project finance lock, created on first use) → original record `FOR UPDATE` (refunds: the payment first, then a refund being corrected) → reference rows and currencies `FOR SHARE` → insert/update. Guards re-take client → project `FOR SHARE` and, for refunds, the payment `FOR UPDATE`. READ COMMITTED only (guards refuse others). Deadlocks and serialisation failures are reported as retryable conflicts; the order is **not claimed deadlock-free**. Reads (project summary) use one REPEATABLE READ read-only transaction, time pages included.

## Formulas (examples)

- Hourly: 40 min at 50 + 90 min at 60 → (40×50 + 90×60)/60 = 123.33 USD.
- Fees: 1,000 USD, marketplace 10 % of gross = 100; processing 3 % after marketplace = 27; net cash after fees = 873.
- FX: 100 EUR at 1.1 USD/EUR, credited 108 USD on a USD contract → amount_usd 110.00; outstanding reduced by 108.
- Outstanding: due 1,000; paid 600; refunded 100; exempted 100 → 1,000 + 100 − 600 − 100 = 400.

## Final review findings (2026-12-19)

Source review of the whole branch: no Critical or High finding, nothing that blocks merging. These stay open:

| Id  | Severity | Finding                                                                                                                                                                                                                                                                                                       | Until it is resolved                                                                                                                                                                              | Planned change                                                                                                                                                                                                                  |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | When the amount due falls after an exemption (lower price, cancelled priced task, less billable time), the balance can go below zero. The project is then "overpaid" with a credit the client never paid, and the overview's overpayments include it. No money moves: refunds are limited to actual payments. | After lowering an amount due, check the project's exemptions, and correct or void one that is larger than needed. Do not treat a credit on a project with exemptions as money owed to the client. | **Financial correctness improvement, required before live financial operations.** Needs a decision on the D15 and D16 rules first (a notice, or a credit limited to money received). The approved formula is unchanged for now. |
| L1  | Low      | A payment cannot be corrected while its currency, marketplace or payment method is deactivated.                                                                                                                                                                                                               | Reactivate it for the correction, then deactivate it again. Never choose another marketplace or method to get past the refusal.                                                                   | Accept the original record's own values in a correction.                                                                                                                                                                        |
| L2  | Low      | An hourly or monthly project with nothing charged and nothing paid is shown as "Paid".                                                                                                                                                                                                                        | Read the status together with the calculated charges.                                                                                                                                             | A separate "nothing due" display.                                                                                                                                                                                               |
| L3  | Low      | The balances on the Finance overview, and the contract value report, refuse to run from 2,000 projects in scope. For the balances, completed and archived projects count. No partial total is shown.                                                                                                          | Use the project report, which is paged and has no such limit.                                                                                                                                     | Raise the limit.                                                                                                                                                                                                                |

L4 (an outdated comment in `scope-sql.ts`) is corrected.

Also accepted: costs of archived projects are protected by the service only ([DATABASE.md](../DATABASE.md), "Finance"); Fees Read can reveal revenue ([PERMISSIONS.md](../PERMISSIONS.md), "Finance").

Before production: the deployment sequence in [DATABASE.md](../DATABASE.md), "Deploying migrations 0014 and 0015".

## Remaining decisions

1. Project base charge for task-based projects (D7).
2. As-of outstanding reproduction rules for reports (D24).
3. Cost allocation to marketplaces/methods (D24: none until agreed).
4. Whether a reason is required for Finance pricing changes (currently audited without text).
5. FN9 exports: which reports, which format, and whether a separate export permission is needed. Not built: the plan only names them.
6. Whether costs may be shown to holders without Salary Read for a single task or a narrow date range: with one developer they give the hourly cost (accepted in D26 for projects; the same inference applies here).
7. M1: what a balance below zero means when the project has exemptions (D15, D16). Required before live financial operations.

Deferred, not built: exports (FN9), the base charge for task-based projects (D7), historical as-of outstanding, cost allocation to marketplaces and payment methods, charts.
