# Zoho Tags & Commission Management — plan and final decisions

Status (2026-12-19): plan approved with corrections. **Batch 1 (ZT1–ZT8, backend) completed; automated verification passed** (run by the user, results in [PROGRESS.md](../PROGRESS.md)). Migration 0015 is applied to the development database and must not be edited. **Batch 2 (ZT9–ZT12) completed on 2026-12-19; automated verification and manual browser testing passed** (run by the user). The corrections after the branch review are written; their tests are NOT RUN.

## Batches

| Batch | Tasks    | Content                                                                                                                                                                                                             |
| ----- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | ZT1–ZT8  | Decisions; schema, guards, privileges, test reset; registry and scopes; rates and exact split; create, edit, list, duplicates, choices; status, commissions, corrections; reports, own commissions, activity; tests |
| 2     | ZT9–ZT12 | Server Actions, pages, forms, project and task tabs, dashboard, HTTP tests, final review                                                                                                                            |

## Final decisions

- **D1** One optional module `tags`, disabled by default, depends on Projects only. Tasks and Finance are optional.
- **D2** A tag belongs to one project for ever, optionally to a task of that project.
- **D3** The customer email is stored in lower case on the tag, not linked to a client contact.
- **D4** New records start Pending.
- **D5** Only Tagged earns a commission; leaving Tagged reverses it.
- **D6** Rejected and Tagged Before may reopen to Pending. Disassociated is final; a re-tag is a new record.
- **D7** Duplicate identity: email + Zoho application, company-wide.
- **D8** Fixed USD amounts. No percentages, no conversion.
- **D9** The application's rate first, then the global default, in force on the tagged date.
- **D10** No rate = tagging is refused. An explicit zero is a rate.
- **D11** When tagging, every selected developer is active and the project owner or a current team member; at least one, also for a zero commission.
- **D12** Earned commissions never change when an employee leaves the project or the company.
- **D13** Equal split; the remaining cents go one each in employee id order.
- **D14** Ledger rows are immutable. A correction is a linked reversal plus a linked replacement.
- **D15** Disassociation reverses 100 % of the commission in force, without a time limit.
- **D16** Corrections and undone taggings keep the original commission date. A disassociation has its own effective date.
- **D17** Finance calculations are unchanged; commissions are reported separately.
- **D18** Completed and cancelled projects allow every tag operation. Archived projects and clients are read-only, corrections and disassociations included.
- **D19** A developer can see their own commissions through a separate permission.

## Rates over time

A rate is an immutable row: application (or none = global default), amount, date from which it applies.

| Operation | What is written                                    | Effect                                                                                                           |
| --------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Supersede | A row with a later date                            | The earlier row keeps applying to its own dates                                                                  |
| Retire    | A row without an amount                            | From its date the application uses the global default. A retired global default means no rate                    |
| Correct   | The wrong row is voided, optionally with a new row | As if the wrong row had never existed. Recorded commissions keep their amount until each is corrected on purpose |

Example: 30 USD from January, 50 USD from March. A tag tagged in February and recorded in April earns 30 USD.

Selection is one SQL function, `chronexa_tag_rule_on(application, date)`, used by the service and by the database guard. One active row per application and date, and one global row per date, so there is never a tie.

## Status changes

| From                    | To                             | Needs                                                   | Commission                          |
| ----------------------- | ------------------------------ | ------------------------------------------------------- | ----------------------------------- |
| Pending                 | Tagged                         | Date ≥ request date; eligible developers; a rate        | Recorded on the tagged date         |
| Pending                 | Tagged before                  | Date                                                    | —                                   |
| Pending                 | Rejected                       | Date, reason                                            | —                                   |
| Rejected, Tagged before | Pending                        | Reason; dated today                                     | —                                   |
| Tagged                  | Disassociated (final)          | Date ≥ tagged date, reason                              | Reversed on the disassociation date |
| Tagged                  | Pending (undo a wrong tagging) | Reason, plus `correct_commissions` and Commissions Edit | Reversed on the original date       |

No date may be in the future (company timezone). The history and the ledger keep the date it took effect and, separately, the time it was recorded.

A **correction** changes the developers of the commission in force, or applies the rate now recorded for the tagged date. Developers who share the commission being replaced may stay after leaving; new ones must be eligible.

## Rules worth knowing

- **Past months can change.** Corrections, undone taggings and late recordings are dated on the original or tagged date, so a commission report of an earlier month can change later. Disassociations do not change earlier months.
- **Undo and tag again** needs every selected developer to be eligible again. To change developers after one of them left, use a correction instead.
- **Repeated requests.** Creating a tag is idempotent by request id. Status changes and corrections carry the expected version: a repeat is refused as stale and writes nothing. A repeated new rate is refused because its date is taken.
- **An inactive application** cannot be chosen, but a pending tag that already has it can still be tagged.
- **Status reasons** are part of the status action; they need no Notes Edit. Reading them needs Notes Read.
- **Finance:** its cash profit does not include tag commissions. There are no payouts, payroll or settlement.

## Not in scope

Exports, Zoho integration, notifications, payroll, payouts, client portal, APIs, webhooks, MCP. Tags are not copied when a project is duplicated.
