# Chronexa — initial product requirements

## Purpose and users

Replace all project tracking spreadsheets for one internal Zoho services company. About 10 employees initially, 10–1,000 client companies, 500–1,000 historical rows. No public signup or commercial multi-tenancy. Staff roles: protected super admin, admin, manager, developer and admin-created custom roles. One role per employee; create/deactivate staff. Admin controls modules globally, role actions, own/assigned/all scopes and financial field visibility. No custom fields now.

## Clients and portal

Authorised staff create companies with contact/channel/country/marketplace, multiple registered emails, notes, files, communication history and ratings. Welcome email includes common portal URL. Registered emails request one-time, 60-minute magic link; verified login gives fixed 60-minute session. No auto-registration. Client can switch among authorised companies. Client can directly invite further emails (working assumption; ownership verification required) and remove access; revoke company access immediately. Client sees own project history, price, paid/outstanding, payment history, billable time, milestones, tasks/subtasks, assigned names, client-visible attachments/notes and progress. No internal notes, actual/non-billable time, salaries, fees/profit or other companies. Read-only except meeting requests and email access management. No approvals or invoice downloads.

**Status (2026-12-21):** Module 13 is implemented and awaits the owner's final verification; it is not released and stays off in production. Staff can enable the portal for a client, authorise emails, send the activation email and choose what is client-visible (Module 13.2). Clients can sign in with a magic link, choose a company (Module 13.3) and see its client-visible projects with status, dates, progress, billable hours, client notes, milestones, and tasks and subtasks with their own page and client notes (Module 13.4). Meeting requests are a later module. Approved changes to the text above: portal access is managed by staff only (no client invitations), and clients see no financial information, employee names, comments or attachments. See [plans/client-portal.md](plans/client-portal.md).

## Projects and work

Business decisions occur outside system then entered. Clients have many projects; projects have many employees, milestones, tasks and unlimited nested subtasks. No standalone tasks. Assign at project/task level, support multiple assignments. Custom statuses, priorities, dates, dependencies, recurring tasks, configurable Zoho application types, fixed/hourly/monthly/free/internal project types. Rich descriptions, comments, links, attachments, templates and duplication. Kanban/list/calendar/Gantt views. Bulk operations with permission checks. Track complaints, rework, missed deadlines and cancellations. Developer own performance reports.

## Time

Manual timesheets only; multiple start/end sessions per entry and duration-only entry; manual override supported. Previous-date edits allowed. No timer, attendance, approval or exceeded-time alert. Six types: proposed, approved, technical estimated, actual, billable, non-billable. Permission controls who edits estimates. Roll up child time without duplication.

## Financial operations

Project-related financial management only. USD reporting, original currency and manual FX; separate gross, marketplace fee, payment fee and net. Global or project/task fee overrides. Flexible multiple/partial payments, statuses unpaid/partly paid/paid/refunded/cancelled/exempted. Task prices roll up into project totals subject to documented no-double-count rule. Salary-based cost and profitability. Configurable payment methods, marketplaces, channels, countries, currencies, application types. No invoices, gateway or Zoho Books integration.

## Tags and commissions

Manual project/task tags, application, email/details, eligible developers selected manually. Statuses pending/tagged/tagged before/rejected/disassociated. Duplicate warning rule to confirm. Global or application-specific rates, equal split among selected developers, reverse on disassociation. No commission payment approval/status workflow. Track tag performance by employee/client/application/month.

## Meetings and notifications

Either authorised staff or client requests meeting. Email client-selected registered recipients; assigned developers and admin notified as appropriate, developer emails in CC so scheduling continues by reply. No booking, acceptance, agenda, recording or meeting integration. Common calendar for project dates/tasks/meetings if confirmed date recorded. In-app, email and browser notifications with per-event/channel preferences; security-critical email exception recommended. Audit who/when/old/new, with redaction.

## Reports and operations

Company revenue, profitability, estimated vs actual, revenue by client/marketplace/country, payment methods, outstanding, tag performance, workload, cancellations, monthly/yearly growth and own developer performance. CSV/Excel/PDF export, filters, no custom report builder or scheduled emails. Historical import with preview, mapping, deduplication, error report. Never import client credentials. Backup and restore, REST API/webhooks and MCP. SMTP Gmail first, Zoho optional. Responsive web only. Target 14-day MVP, not guaranteed full production scope.
