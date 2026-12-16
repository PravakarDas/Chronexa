# Business rules and open decisions

## Confirmed

- Timesheets: sum non-overlapping sessions within an entry, or use explicit manual duration/override; preserve original sessions and override audit. Multiple project entries may overlap (user allows multiple concurrent projects); flag rather than silently erase. Use minutes. Project totals include direct entries and descendant entries once. No timesheet approvals.
- Financial reporting USD, original amount/currency and manual FX retained. Separate marketplace and payment fees. Partial payments and refunds are separate ledger records; distinguish billed from received, outstanding and net received. Salary-derived cost uses salary and standard working hours snapshot. Project/task prices must not be counted twice. Use exact arithmetic and explicit rounding. Profit is project-level estimate, excluding untracked overhead/tax.
- Tag commission = configured tag rate / manually chosen eligible developers; store rate and participant snapshot. Round to cents with deterministic remainder allocation. Disassociation creates negative adjustment linked to original, idempotent. No deletion of financial history.
- Client membership is always checked at access time, even after valid magic-link login. Invite verifies new email. Fixed 60-min sessions and one-time 60-min links. No public signup; generic responses to unknown emails, token hashing, rate limits, no token logs. Staff 2FA required. Disable core security modules from global toggles.
- Clients (confirmed 2026-12-15, Client and Company Management):
  - **Codes:** `CL-00001` upwards from a database sequence; unique, immutable, never reused; gaps allowed; widens past `CL-99999` to `CL-100000`.
  - **Owner:** the creator by default. Only someone with `clients.update` and `clients.view` at All scope can change it, and only to an active employee with an active role. Ownership is account responsibility, not developer assignment; the Own scope means "clients I own".
  - **Status:** Active = normal relationship. Inactive = paused; new projects will be blocked (`assertClientOpenForNewWork`). Archived = read-only, hidden from default lists and pickers. Restore returns an archived client to Inactive; activation is separate. When Projects exist, archiving is blocked while open projects exist.
  - **Duplicate names:** allowed after a warning that the user confirms. The warning only lists clients the user can see.
  - **Contacts:** zero or more per client, each with an email or a phone. Several emails means several contacts; the same email may belong to contacts of different clients. No duplicate email within one client, including inactive contacts; a phone-only contact may not repeat the same name and number, but different people may share a company number. Emails are stored lower-case. Contacts are deactivated, never deleted, and are separate from employees and portal identities.
  - **Primary contact:** exactly one while active contacts exist; the first active contact becomes primary. Deactivating the primary requires choosing an active successor when others remain; the last active contact may be deactivated, leaving no primary. A reactivated contact becomes primary only if there is none. Contacts of an archived client cannot change.
  - **Countries:** ISO 3166-1 alpha-2 list preloaded; administrators activate and deactivate countries. Records keep a deactivated country; it cannot be newly chosen.
  - **Reference data:** marketplaces and contact channels start empty and are maintained in Administration → Reference data. Items are deactivated or archived, never deleted; records keep them. Labels are unique per list, ignoring case.
  - **Internal notes:** their text is never stored in audit history; only the fact that notes changed.
  - **Welcome email:** deferred to the Client Portal phase. Requirements kept: includes the portal URL; historical imports never send it automatically; authorised manual resend.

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
