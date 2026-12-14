# Business rules and open decisions
## Confirmed
- Timesheets: sum non-overlapping sessions within an entry, or use explicit manual duration/override; preserve original sessions and override audit. Multiple project entries may overlap (user allows multiple concurrent projects); flag rather than silently erase. Use minutes. Project totals include direct entries and descendant entries once. No timesheet approvals.
- Financial reporting USD, original amount/currency and manual FX retained. Separate marketplace and payment fees. Partial payments and refunds are separate ledger records; distinguish billed from received, outstanding and net received. Salary-derived cost uses salary and standard working hours snapshot. Project/task prices must not be counted twice. Use exact arithmetic and explicit rounding. Profit is project-level estimate, excluding untracked overhead/tax.
- Tag commission = configured tag rate / manually chosen eligible developers; store rate and participant snapshot. Round to cents with deterministic remainder allocation. Disassociation creates negative adjustment linked to original, idempotent. No deletion of financial history.
- Client membership is always checked at access time, even after valid magic-link login. Invite verifies new email. Fixed 60-min sessions and one-time 60-min links. No public signup; generic responses to unknown emails, token hashing, rate limits, no token logs. Staff 2FA required. Disable core security modules from global toggles.
## Decisions to confirm before implementing relevant module
1. Duplicate tag definition: proposed email + Zoho application warning across projects, allow authorised override; clarify repeated valid tags.
2. Task price rollup: proposed explicit project base charge plus independently priced tasks; no nested double count. Confirm fixed-price inclusions.
3. Salary cost denominator and salary currency: proposed configurable monthly standard hours and manual FX snapshots. Confirm actual vs billable cost basis (recommend actual).
4. Fee basis: proposed payment processing percentage after marketplace fee; confirm per payment vs order, fixed fees, rounding, exemptions/refunds and exchange direction.
5. Client email access: proposed direct invitations by authorised client contact, no admin approval; confirm whether every contact can invite/revoke and protect last access contact.
6. Meeting date: email-only negotiation confirmed; proposed optional manually entered confirmed date for calendar, no reminders/approval. Confirm if desired.
7. Time rollups: clarify parent estimates vs child totals and billable/non-billable classification when billable differs from actual. Confirm timezone default (proposed Asia/Dhaka).
8. Commission eligibility changes after completion, re-tag and reinstatement policy; prevent duplicate reversals.
9. Define finance report dates (completion vs payment), migration interpretation of ambiguous sheet columns, and visibility of client attachments. Do not assume blank amounts are zero or infer real data.
