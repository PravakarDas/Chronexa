# Client portal and meeting requests (Module 13)

Branch `feat/client-portal-meeting-requests`. Rules: [BUSINESS_RULES.md](../BUSINESS_RULES.md) "Client portal". Permissions: [PERMISSIONS.md](../PERMISSIONS.md) "Portal and client visibility". Tables and guards: [DATABASE.md](../DATABASE.md) "Client portal foundation".

| Phase | Content                                                                                | State                                           |
| ----- | -------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 13.1  | Database, module registry, permissions                                                 | Done, verified, committed (`d37eb2b`)           |
| 13.2  | Staff-side portal management, activation email, visibility permissions                 | Implemented, awaiting verification by the owner |
| 13.3  | Magic-link login, sessions, revocation                                                 | Not started, not authorised                     |
| Later | Client dashboard, project pages, company switcher, client-safe reads, meeting requests | Not started, not authorised                     |

## Phase 13.2: where things are

- `server/modules/portal/access-service.ts`: enable, disable, add, deactivate, reactivate, remove, resend, and the read for the Portal tab.
- `server/modules/portal/grant-service.ts`: the grant and the activation email, shared with client creation (`createClient`, `enablePortal: true`).
- `server/modules/projects/visibility-service.ts` and `server/modules/tasks/visibility-service.ts`: change the client visibility and nothing else.

Lock order: actor and module settings → client → access → identity. Client creation also takes an advisory lock on the client's name when the portal is chosen, so a double submission meets the duplicate-name check.

## Do not switch the module on in production before Phase 13.3

There is no portal page yet. Activation emails already contain `<BETTER_AUTH_URL>/portal`, which today leads a visitor to the staff sign-in page.

## What Phase 13.3 must add

Phase 13.2 changes access records only. No login token or session exists, so **nothing is revoked today**. Phase 13.3 must revoke in the same transaction as each change below, after the access rows are locked, in the lock order of `server/modules/portal/schema.ts`:

| Change                        | Place                                                      | Revoke                                                                                                       |
| ----------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Access deactivated or removed | `access-service.ts`, `changeAccess`                        | Open tokens and sessions of the identity if it has no other usable access; otherwise the request check below |
| Portal disabled for a client  | `access-service.ts`, `disablePortal`                       | The same, for every identity with access to the client (identities in id order)                              |
| Client archived               | `clients/client-service.ts`, `changeLifecycle` (`archive`) | The same                                                                                                     |
| Module switched off           | `access/module-service.ts`, `setModuleEnabled`             | Every open token and session, also when `affected` contains `portal` through Clients or Projects             |
| "Sign out" by staff           | New action, `portal.revoke_sessions`                       | Every open token and session of the identity                                                                 |

Every portal request must also check, on the server: module on, session valid, access `active`, `client.portal_enabled`, client not archived. A session belongs to an identity, not to one company, so revoking alone does not end access to one of several companies.

Phase 13.3 must also: revoke an expired unused token before issuing a new one (it still counts as open); add `/portal` to the public pages in `proxy.ts`; use `consumePortalRateLimit` with an HMAC of the email, never the email itself.
