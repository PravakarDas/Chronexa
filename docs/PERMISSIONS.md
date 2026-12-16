# Permissions

How Chronexa decides who can do what, and how a new module adds its own permissions. Read this before adding a page, Server Action, REST handler or MCP tool.

Authentication (Better Auth: users, accounts, sessions) answers _who is this_. Authorization (the tables in this document) answers _what may they do_. The two are separate. A signed-in user with no employee record has no access to staff pages.

## Model

| Table             | Purpose                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role`            | Named set of permissions. `is_protected` marks Super Admin. `is_system` marks the seeded presets. Archived roles have `archived_at` set and are always inactive. `version` is used for optimistic locking.                                              |
| `role_permission` | One row per granted key: `(role_id, permission_key, scope)`. `scope` is `own`, `assigned` or `all` for scoped actions, and null otherwise.                                                                                                              |
| `employee`        | Links a Better Auth `user` to exactly one role. Has `status` (`active` / `inactive`) and `is_protected` (the original administrator).                                                                                                                   |
| `module_setting`  | Company-wide on/off switch per module. If there is no row, the module's default applies.                                                                                                                                                                |
| `audit_log`       | Append-only record of every access change. Triggers reject `UPDATE`, `DELETE` and `TRUNCATE`, and the production runtime role has only `SELECT` and `INSERT`. A superuser or the table owner can still bypass triggers; see [DATABASE.md](DATABASE.md). |

Roles are never physically deleted through the application. Use **Archive**, which can be undone with **Restore**. In production the runtime role has no `DELETE` privilege on `role`.

What the database itself enforces, and the limits of those protections, are described in [DATABASE.md](DATABASE.md).

## Permission keys

- Actions: `<module>.<action>`, for example `roles.edit` or `audit.view`.
- Field groups: `<module>.fields.<group>.read` and `<module>.fields.<group>.edit`. Edit includes read, so only one of the two is ever stored.

Keys are defined in code by the module registry (`server/core/registry/`). The database only stores grants. A stored key whose module is not registered grants nothing. The role editor lists it, and saving the role keeps it unchanged, so the permission applies again if the module is registered again. Duplicating a role copies registered grants only.

## Scopes

| Scope    | Meaning                                                                       |
| -------- | ----------------------------------------------------------------------------- |
| Own      | Records that belong to the user. Each module defines what "own" means.        |
| Assigned | Records assigned to the user, plus their own. Each module defines "assigned". |
| All      | Every record.                                                                 |

All > Assigned > Own. An action lists the scopes it supports; unscoped actions (for example `roles.edit`) have none. Scopes are applied as SQL conditions by `scopeWhere()`, so lists, counts, exports, search, sorting and totals all see the same rows.

Current module definitions:

- `employees.view`: own = the employee's own record.
- `employees.view_activity`: own = the audit history of the employee's own record.
- `audit.view` and `audit.export`: own = entries for actions the signed-in employee performed.

## Current catalogue

| Module                       | Core | Actions                                                                                                        | Scopes                                      |
| ---------------------------- | ---- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Roles (`roles`)              | yes  | `view`, `create`, `edit`, `archive`                                                                            | none                                        |
| Employees (`employees`)      | yes  | `view`, `create`, `update`, `assign_role`, `invite`, `deactivate`, `activate`, `view_activity`                 | `view`, `view_activity`: own, all           |
| Modules (`modules`)          | yes  | `view`, `manage`                                                                                               | none                                        |
| Audit log (`audit`)          | yes  | `view`, `export`                                                                                               | own, all                                    |
| System settings (`settings`) | yes  | `view`, `manage`                                                                                               | none                                        |
| Clients (`clients`)          | no   | `view`, `create`, `update`, `manage_contacts`, `activate`, `deactivate`, `archive`, `restore`, `view_activity` | `view`, `view_activity`: own, assigned, all |

Every action except `view` requires `<module>.view`, at the same or a wider scope. Only Clients defines field groups (below). Core modules cannot be disabled; Clients is optional and enabled by default.

Employee actions (migration 0004, Employee Management):

| Action          | Allows                                                                                 | Requires         |
| --------------- | -------------------------------------------------------------------------------------- | ---------------- |
| `create`        | Create an employee account; an invitation is always sent, so it also requires `invite` | `view`, `invite` |
| `update`        | Edit name, professional profile and, while the invitation is pending, the work email   | `view`           |
| `assign_role`   | Change an employee's role (unchanged key, so stored grants stay valid)                 | `view`           |
| `invite`        | Resend and cancel invitations                                                          | `view`           |
| `deactivate`    | Set an employee inactive, delete all their sessions and revoke any open invitation     | `view`           |
| `activate`      | Restore a deactivated employee (back to `invited` if they never set a password)        | `view`           |
| `view_activity` | See the audit history of an employee record                                            | `view`           |

No seeded role receives the new actions; Super Admin holds them implicitly. Grant them in Administration → Roles. The escalation rule applies to employee management too: an actor can only create, edit, invite, deactivate or activate an employee whose role grants nothing the actor lacks. Nobody changes the protected account's status or email, and nobody edits or changes the status of their own record through these actions.

Client actions (migration 0005, Client and Company Management):

| Action            | Allows                                                                                                 | Requires |
| ----------------- | ------------------------------------------------------------------------------------------------------ | -------- |
| `view`            | List and open clients in scope                                                                         | —        |
| `create`          | Create a client; the creator becomes the owner. With a primary contact it also needs `manage_contacts` | `view`   |
| `update`          | Edit client details. Changing the owner also needs `view` at **All** scope                             | `view`   |
| `manage_contacts` | Add, edit, make primary, deactivate and reactivate contacts                                            | `view`   |
| `activate`        | Make an inactive client active                                                                         | `view`   |
| `deactivate`      | Make a client inactive (paused; future project creation blocked)                                       | `view`   |
| `archive`         | Archive a client (read-only, hidden from defaults and pickers)                                         | `view`   |
| `restore`         | Restore an archived client; it returns as inactive                                                     | `view`   |
| `view_activity`   | See the audit history of a client in scope                                                             | `view`   |

Client scopes: **Own** = clients whose `owner_user_id` is the employee. **Assigned** grants exactly what Own grants until Project Management exists (then it adds clients of projects the employee is assigned to). **All** = every client. Ownership is an account-management responsibility, not developer assignment. Out-of-scope and missing clients are both reported as not found, on pages and in every service and Server Action, including contacts (always checked through their client) and the client's activity.

Client field groups:

| Group             | Properties                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `internal_notes`  | `internalNotes`                                                                                 |
| `contact_details` | client `phone` and `address`; contact `email` and `phone`; list `primaryContactEmail` / `Phone` |

Without Read, these values are never sent to the browser and are not searched (so results and totals reveal nothing). Internal notes are never searched or sorted for anyone. Sending a protected property without Edit is refused, even when the value is unchanged. Renaming a contact needs Read on `contact_details` (the name is part of the phone-only duplicate rule, so a rename could otherwise reveal whether two hidden numbers match); the job title stays editable with `manage_contacts` alone. Creating a client with a primary contact needs `manage_contacts` and Edit on `contact_details`.

No seeded role receives any Clients action or field permission; Super Admin holds them implicitly. Reference data (countries, marketplaces, contact channels) is managed with `settings.view` / `settings.manage`; client forms read active options without settings permissions.

## Seeded roles (migration 0001)

| Role                    | Grants                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Super Admin (protected) | Everything in every enabled module, including modules added later. Stored grants are not used.                                                     |
| Admin                   | `roles.view/create/edit/archive`, `employees.view` (all), `employees.assign_role`, `modules.view/manage`, `audit.view` (all), `audit.export` (all) |
| Manager                 | `roles.view`, `employees.view` (all), `audit.view` (own)                                                                                           |
| Developer               | none                                                                                                                                               |

These are presets. Code never checks role names or keys; it only checks permissions. New modules grant nothing to existing roles. An administrator grants new permissions explicitly.

## Decision order (`authorize()` in `server/core/authz/authorize.ts`)

The check fails closed: anything it cannot positively confirm is denied.

1. Not signed in: `UNAUTHENTICATED`.
2. No employee record, employee inactive, or role inactive or archived: `NO_ACCESS`.
3. Key not registered: `UNKNOWN_PERMISSION`. In development this is also logged.
4. Module or one of its dependencies disabled: `MODULE_DISABLED`. This applies to Super Admin too.
5. Super Admin: allowed at the widest scope.
6. Stored grant with a scope the action allows: allowed at that scope.
7. Every prerequisite (`requires`) must also be granted at the same or a wider scope; otherwise denied.

Access is re-read from the database on every request, so a role or permission change applies to the affected employees on their next request. The HTTP security tests check this for revoked permissions, role changes and deactivation.

## Escalation rules

These are enforced in the services, not only in the UI. Every role and role-assignment change re-reads the acting employee's access inside its own transaction (`lockActor()` in `server/core/authz/actor.ts`). It locks their employee row, role row and the module switches until the change commits. A permission revoked, or a module disabled, after the request started is therefore enforced, and cannot change between the check and the commit.

- No one can grant a permission they do not hold, or a wider scope than their own.
- Permissions of a disabled module cannot be newly granted or widened, even by Super Admin. Grants a role already holds are kept when the role is saved, so disabling a module does not lock the roles that use it. The role editor does not offer a disabled module's permissions.
- No one can edit the role they hold.
- No one can edit, duplicate, archive or deactivate a role that has permissions they do not hold.
- No one can assign a role with permissions they do not hold, or change an employee whose current role has permissions they do not hold.
- The Super Admin role cannot be edited, deactivated or archived. Only the protected account can hold it, and that account cannot be reassigned, deactivated or deleted. Database triggers enforce this too, for every connection that is not a superuser or the table owner ([DATABASE.md](DATABASE.md)).
- Roles with employees cannot be deactivated or archived. Inactive and archived roles cannot be assigned. The database serialises a role change and an assignment to the same role (migration 0002), so neither can slip past the other.
- At least one active administrator always remains. This is checked under an advisory lock.

## Visibility of member counts

How many employees hold a role is employee information. It is shown (roles list, role page, and the message when deactivation or archiving is blocked) only to viewers with `employees.view` at the All scope. Others see roles without counts, and no Members tab.

## Field access

Each field group is None, Read or Edit:

- `maskFields()` removes unreadable properties from returned records. Hidden fields are not returned at all.
- `assertWritableFields()` rejects writes to fields without edit access.
- `assertQueryableFields()` rejects filtering, sorting or totals on fields the user cannot read.

Audit entries are masked using the module that owns the entity type. Masking applies to top-level properties of the before/after payload only.

Clients is the first module with field groups. Its services apply them in every list, detail, search, activity view and write; audit payloads keep protected values at the top level only (never nested), and internal-note text is never written to the audit log (only `internalNotesChanged: true`).

**Record scope in the global audit log.** A module can declare `auditRecordScope` in the registry. For Clients, entries with `entity_type = 'client'` are visible in Administration → Audit log and its CSV export only for clients the viewer can see through `clients.view`. Without `clients.view` (or with the module disabled) no client entries are shown, whatever the `audit.view` scope. The registry rejects an `auditRecordScope` whose entity type or action does not belong to the module.

## Enforcement rules for all code

- Call services from `server/modules/*`. Services call `authorize()` themselves. Pages, Server Actions, REST handlers and MCP tools are thin adapters over the same services.
- Never rely on hiding a button, the sidebar or the proxy. `contexts/permissions-context.tsx` (`useCan`) is for display only.
- Pages use `requirePagePermission(key)` (redirects to `/forbidden`) or `requireStaffPage()`.
- Server Actions use `runAction()`, which returns an `ActionResult` and never exposes internal errors.
- Every mutation writes an audit entry in the same transaction (`writeAudit`). Secrets are redacted by key name.

## Adding a module

1. Create `server/core/registry/modules/<key>.ts` with `defineModule({...})`: key, label, description, `core`, `defaultEnabled`, optional `dependsOn`, `actions` (each with optional `scopes` and `requires`), optional `fields` (groups with `properties` and `sensitivity`), `scope.own` / `scope.assigned` SQL builders for scoped actions, and `entityTypes` for audit masking.
2. Add it to `APP_MODULES` in `server/core/registry/index.ts`. Registry validation runs at startup and in tests. It rejects bad keys, unknown prerequisites, scoped actions without scope builders and dependency cycles.
3. No migration is needed for the permissions themselves, and no existing role gets them. Grant them in **Administration → Roles**.
4. In the module's services, call `authorize()` and apply `scopeWhere()`, `maskFields()`, `assertWritableFields()` and `assertQueryableFields()`.
5. Add tests using `test/test-registry.ts` as the pattern. Tests run against `chronexa_test` only.

## Audit context

Audit entries record the user agent and, when known, the client IP. The IP comes from `X-Forwarded-For` only when `TRUSTED_PROXY_IPS` lists the trusted reverse proxies. The header is read from the right: entries inside a trusted range are skipped, and the first other address is the client. Anything the client supplied further left is ignored, and a malformed or all-trusted chain gives no IP. Without the setting the IP is not recorded, because Next.js does not expose the connection address to Server Components or Server Actions. Better Auth sessions and sign-in rate limiting use the same rule (`server/core/trusted-proxy.ts`). See `server/core/request-ip.ts` and [SECURITY.md](SECURITY.md).

## Bootstrap

`pnpm access:bootstrap` (local databases only; it refuses `NODE_ENV=production`) finds the user with `SEED_ADMIN_EMAIL` and creates their protected employee record with the Super Admin role. It keeps the user's ID, account and sessions. It is idempotent and audited. Until it has run, nobody can open staff pages.

## Testing

`pnpm test` needs `DATABASE_URL_TEST`, which must name a local database exactly `chronexa_test`. The test database is dropped, recreated and migrated on every run. Before each test it is truncated, after re-checking `current_database()` on the same connection. Because migration 0002 blocks `TRUNCATE`, the cleanup switches that one transaction to replica mode (`SET LOCAL session_replication_role = replica`). That needs the local superuser and is never possible for the production runtime role. The tests never touch the development database.

`pnpm test:http` builds the app and starts it on `127.0.0.1:3100` (`HTTP_TEST_PORT`) against `chronexa_test`, with synthetic users and a random password that is never printed. It refuses to start if the port is already in use. It confirms the server is on the test database by signing in as a user that exists only there. It covers:

- every role's access to every admin page;
- users with no access;
- direct URLs;
- removed demo routes;
- public sign-up;
- tampered, signed-out and re-used sessions;
- permission changes taking effect on the next request.
