# Client portal and meeting requests (Module 13)

Branch `feat/client-portal-meeting-requests`. Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) "Client portal". Permissions: [PERMISSIONS.md](../PERMISSIONS.md) "Portal and client visibility". Tables and guards: [DATABASE.md](../DATABASE.md) "Client portal foundation".

| Phase | Content                                                                | State                                           |
| ----- | ---------------------------------------------------------------------- | ----------------------------------------------- |
| 13.1  | Database, module registry, permissions                                 | Done, verified, committed (`d37eb2b`)           |
| 13.2  | Staff-side portal management, activation email, visibility permissions | Done, verified, committed (`fd87d49`)           |
| 13.3  | Magic-link login, sessions, company choice, revocation                 | Implemented, awaiting verification by the owner |
| Later | Client dashboard, project pages, client-safe reads, meeting requests   | Not started, not authorised                     |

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
| `/portal/[clientId]` | Welcome page only                                           |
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

## Manual checks in a browser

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

## Before switching the module on in production

Wait for the owner's verification and approval. The welcome page shows no project information until the later phases.
