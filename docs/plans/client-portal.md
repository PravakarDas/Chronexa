# Client portal and meeting requests (Module 13)

Branch `feat/client-portal-meeting-requests`. Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) "Client portal". Permissions: [PERMISSIONS.md](../PERMISSIONS.md) "Portal and client visibility". Tables and guards: [DATABASE.md](../DATABASE.md) "Client portal foundation".

| Phase  | Content                                                                | State                                                 |
| ------ | ---------------------------------------------------------------------- | ----------------------------------------------------- |
| 13.1   | Database, module registry, permissions                                 | Done, verified, committed (`d37eb2b`)                 |
| 13.2   | Staff-side portal management, activation email, visibility permissions | Done, verified, committed (`fd87d49`)                 |
| 13.3   | Magic-link login, sessions, company choice, revocation                 | Done, verified, committed (`a5d3ebc`)                 |
| 13.4   | Client dashboard, project pages, client-safe reads                     | Done, verified, committed (`57ef3ec`, `b505a29`)      |
| 13.4.1 | Page of one task                                                       | Committed (`cb87dd1`), in the final verification      |
| 13.4.2 | Client notes of tasks and subtasks                                     | Committed (`c198c03`), in the final verification      |
| 13.5   | Security review and hardening                                          | Implemented 2026-12-21, in the final verification     |
| 13.6   | Final functional review and release preparation                        | Prepared; release needs the owner's explicit approval |

Module 13 is implemented and awaits the owner's final verification. Meeting requests are Module 14 and not started.

## Phase 13.2: where things are

- `server/modules/portal/access-service.ts`: enable, disable, add, deactivate, reactivate, remove, resend, and the read for the Portal tab.
- `server/modules/portal/grant-service.ts`: the grant and the activation email, shared with client creation (`createClient`, `enablePortal: true`).
- `server/modules/projects/visibility-service.ts` and `server/modules/tasks/visibility-service.ts`: change the client visibility and nothing else.

Lock order: actor and module settings → client → access → identity. Client creation also takes an advisory lock on the client's name when the portal is chosen, so a double submission meets the duplicate-name check.

## Phase 13.3: where things are

Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md). Security, limits, cookie: [SECURITY.md](../SECURITY.md) "Client portal sign-in". Locks and cleanup: [DATABASE.md](../DATABASE.md). Structure: [ARCHITECTURE.md](../ARCHITECTURE.md). No migration, dependency or environment variable was added.

| Route                | What it is                                                  |
| -------------------- | ----------------------------------------------------------- |
| `/portal`            | Login page; leads on when already signed in                 |
| `/portal/verify`     | Confirmation page of the emailed link                       |
| `/portal/companies`  | Choice of company; with one company it leads straight to it |
| `/portal/[clientId]` | Dashboard (Phase 13.4; a welcome page before)               |
| `/portal/api/login`  | `POST { email }`                                            |
| `/portal/api/verify` | `POST { token }`                                            |
| `/portal/api/logout` | `POST`                                                      |

| Change                                       | Place                                                      | Ends sessions and links of                |
| -------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- |
| Access deactivated or removed                | `access-service.ts`, `changeAccess`                        | That person                               |
| Portal disabled for a client                 | `access-service.ts`, `disablePortal`                       | Everyone with active access to the client |
| Client archived (when its portal was on)     | `clients/client-service.ts`, `changeLifecycle` (`archive`) | Everyone with active access to the client |
| Portal module off, also through a dependency | `access/module-service.ts`, `setModuleEnabled`             | Everyone                                  |
| "Sign out" by staff                          | `access-service.ts`, `revokePortalSessions`                | That person                               |

**Revocation policy:** always, even if the person has other companies. An earlier version of this document suggested sparing people with other usable access; the Phase 13.3 brief (and the approved Phase 13.0 plan) ask for the stricter rule. Sessions stay identity-level; there is no session per company.

## Phase 13.4: where things are

Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) "Client portal". Data protection: [SECURITY.md](../SECURITY.md) "Client portal project data". No migration, dependency, environment variable or API endpoint was added: pages read on the server.

| Route                                                          | What it is                                               |
| -------------------------------------------------------------- | -------------------------------------------------------- |
| `/portal/[clientId]?page=`                                     | Visible projects, 24 per page                            |
| `/portal/[clientId]/projects/[projectId]?page=`                | One project: notes, milestones, tasks in pages           |
| `/portal/[clientId]/projects/[projectId]/tasks/[taskId]?page=` | One task: details and visible subtasks in pages (13.4.1) |

- `server/modules/portal/query-service.ts`: `listPortalProjects`, `getPortalProject`, `getPortalTask` and the client-safe types.
- `server/modules/timesheets/portal-hours.ts`: billable sums.
- `features/portal/components/portal-project*.tsx`: screens. `portal-link-pending.tsx` is the loading indicator; `loading.tsx` is not allowed under `app/`, because it would answer 200 before access is checked.
- `app/portal/error.tsx`, `app/portal/not-found.tsx`: error and 404 pages of the portal.

Progress, exactly: leaves = visible tasks without a visible direct subtask; total = leaves − cancelled leaves; done = completed leaves; percent = floor(done × 100 / total). No leaves: "No tasks yet". Only cancelled leaves: "All tasks cancelled". A task with visible subtasks uses the same formula over the leaves below it; a leaf has no percentage, only its status.

## Manual checks in a browser: projects (13.4)

Use local data. In one test client, show a project with "Visible to Client", and within it some tasks, subtasks and milestones; leave others internal.

1. Sign in: the dashboard shows the company name and only visible projects, with status, dates, progress and billable hours.
2. A client without visible projects shows "No projects to show yet".
3. Open a project: client notes, milestones, tasks. No description, employee name, code, price or approved hours.
4. Open and close "Subtasks" under a task, also by keyboard: each subtask shows its status and dates, and the task's progress matches them. Make a parent task internal and keep its subtask visible: after a reload the subtask is at the top level, without a trace of the parent.
5. Complete, cancel and add internal tasks: progress changes only for visible ones.
6. Record billable time on an internal task: only the project total grows.
7. Complete, cancel and archive visible projects: they stay listed; the archived one says "Archived" and "Read-only".
8. Hide the project as staff and reload the portal page: not found. Show it again: it is back.
9. Put another client's project id, and an internal one, in the URL: not found.
10. With two companies, switch between them: each shows its own projects, and the session end does not move.
11. Switch Timesheets off: hours disappear. Switch Tasks off: progress, tasks and milestones disappear. Switch both on again.
12. Disable the client's portal and click anything: the login page.
13. As staff: project, task, milestone and time pages look and work as before.
14. Repeat 1–4 on a phone width, in dark mode and with the keyboard only.

## Manual checks in a browser: task page (13.4.1)

1. In a project, click a task name: its page opens. "Subtasks" still opens and closes without leaving the page; with the keyboard, the name and "Subtasks" are separate stops.
2. The page shows the status, dates, progress, hours and milestone of the project page, and no description, employee, code or approved hours.
3. Open a subtask from there. The breadcrumb names the tasks above it; each link and "Back to project" work.
4. A task without visible subtasks says "No subtasks to show", also when it has internal ones.
5. Open a visible subtask of an internal task: the breadcrumb goes from the project straight to it.
6. Put into the URL the id of an internal task, of a task of another project and of another client's task: not found each time.
7. With a task page open, make the task internal as staff and reload: not found.
8. Open a task of an archived project: "Archived", and nothing to edit.
9. Switch company from a task page. Disable the portal and reload: the login page.
10. Repeat 1–3 on a phone width, with a very long task name, and in dark mode.
11. As staff, open a project and a task: both look and work as before.

## Phase 13.4.2: client notes of tasks

Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) "Client notes of tasks". Migration 0017: [DATABASE.md](../DATABASE.md). `server/modules/tasks/client-notes-service.ts` changes only the notes; the task form sends them through `createTask` and `updateTask`. The project page shortens long notes to three lines; the task page shows all.

Manual checks, after applying the migration:

1. Administration → Roles: "Manage client notes" is under Tasks and no role has it. Grant it to one test role.
2. With it, create a task and a subtask with client notes, and edit them in the form and with "Edit" under "Client Notes" on the task page. The description and the visibility stay as they were.
3. Without it, but with Edit: the form has no Client Notes, and the task page shows them without "Edit".
4. In the portal the notes appear as "Client Update" for visible tasks and subtasks, in the project and on the task page. A task without notes has no such section.
5. Change the notes and reload the portal: the new text. Clear them: the section is gone.
6. Make the task internal: task and notes are gone.
7. Write `<script>alert(1)</script>` and a link: no alert, the link opens in a new tab.
8. The Activity tab says who changed the notes, without the text.
9. Archive a project: its notes can be read in the portal and cannot be edited by staff.
10. Project notes still save, and a task form without notes works as before.

## Manual checks in a browser: sign-in (13.3)

Use local data and Mailpit (`http://127.0.0.1:8025`). Enable the Portal module and the portal of two test clients for one test address, and of a third for another.

1. Signed in as staff, open `/portal`: the portal login page appears, and the network tab shows no request to `/api/auth/get-session`.
2. Request a link for an unknown address and for a known one: same message. Only the known one arrives.
3. Open the link: the address bar loses `#token=…` at once, and nothing happens until "Continue to Client Portal".
4. Continue: the company choice appears. Open each company, switch, reload, use Back and Forward.
5. Open the used link again, and an older link after requesting a newer one: "Login link not valid", with a way to request a new one.
6. With a link open, paste a second link into the same tab: the new one is used.
7. Put the id of the third client in the URL: not found, without its name.
8. Application tab: the cookie has path `/portal`, HttpOnly, Lax (and Secure over https); nothing is in local or session storage.
9. Sign out of the portal: the staff tab still works. Sign in again, then sign out as staff: the portal still works.
10. In the client's Portal tab use "Sign out", "Deactivate", "Remove", "Disable portal", and archive a test client: each time the portal tab returns to the login page on its next click.
11. Switch the Portal module off, then on: the old session stays ended.
12. Leave a session for 60 minutes: the page returns to the login page by itself.
13. Staff regression after the `AuthProvider` move: sign in, sidebar name and picture, profile menu, sign out, invitation, password reset, the no-access page.
14. Repeat 1–5 on a phone width, in dark mode, and with the keyboard only.

## Manual checks in a browser: final review (13.5, 13.6)

1. Give a task client notes of several thousand characters: the project page shows three lines, the task page all of them. A link in the visible part works in both.
2. Give a project and a company a 100-character name without spaces: nothing runs out of its card or button on a phone width.
3. As staff, disable a portal, deactivate its primary contact's address and enable the portal again: the question says who gets access, and the deactivated address stays deactivated.

## Task pages (13.6.1, 2026-12-23)

A project page lists its top-level tasks, and a task page its subtasks, in pages of whole tasks: each task stays together with its visible subtasks, and a page holds at most 1,000 tasks counting those subtasks. A task with more than that below it gets a page of its own, where its first subtasks are listed with a note; its own page lists all of its subtasks, again in pages. So every visible task can be reached by links. "Previous" and "Next" with "Page n of m" appear only with more than one page. `?page=` that is not a number, too small or too large gives the nearest page. Pages count visible tasks only. Progress and hours always cover the whole project or task, the same on every page.

Manual checks: in a test project add more than 1,000 visible tasks (for example by copying a task in SQL on the local database), then:

1. Page 1 shows "Page 1 of 2" and "Next"; page 2 "Previous". Progress and billable hours are the same on both.
2. A task with subtasks is never split between pages.
3. `?page=0`, `?page=abc` and `?page=99` show the first or last page.
4. On a phone width and with the keyboard, the page links work and are reachable.

## Known limits

- Every project and task page reads all visible tasks of the project once, without their notes, because progress, hours and the pages need them. Notes are read only for the tasks on the page.
- No browser test framework: layout, keyboard use and dark mode are checked by hand with the lists above.
- Security limits: [SECURITY.md](../SECURITY.md), "Known limits" under "Client portal sign-in".

## Release checklist

The module stays **off** in production until the owner approves the release.

1. The final verification is complete: all commands and all lists above.
2. Migrations and privileges: [DATABASE.md](../DATABASE.md), "Deploying migrations 0016 and 0017".
3. Configuration ([.env.example](../../.env.example)); the portal has no variables of its own:
   - `BETTER_AUTH_URL`: the public https address. Links, the allowed origin and the Secure cookie follow it.
   - `BETTER_AUTH_SECRET`: at least 32 characters.
   - `TRUSTED_PROXY_IPS`, and a proxy that replaces `X-Forwarded-For`: [SECURITY.md](../SECURITY.md).
   - `SMTP_*` and `MAIL_FROM`: a real sender. Send a test email to an own address, and check the sender domain's SPF, DKIM and DMARC.
   - A stop period of at least 45 seconds for the container.
4. Permissions: no role has the portal, visibility or client notes permissions. Grant them on purpose.
5. Read what is "Visible to Client" before switching the module on: clients see it at once.
6. First enable one test client with an own address, and walk through sign-in, project, task and sign-out.
7. Finance finding M1 ([finance.md](finance.md)) must be fixed before any balance is ever shown to clients. The portal shows none.

Attachments are not part of Module 13; they come with the shared attachment system.

**Going back:** switch the Portal module off (Administration → Modules). Everyone is signed out, no link works, and access records stay.
