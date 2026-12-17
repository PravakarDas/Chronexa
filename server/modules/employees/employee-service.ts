// Employee management: create (with invitation), read, edit profile,
// deactivate and activate. Role changes stay in access/assignment-service
// (assignRole). Every mutation re-reads the actor under lock (lockActor),
// applies the escalation rules, writes an audit entry in the same
// transaction, and uses optimistic locking (employee.version).
import "server-only";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
} from "@/server/core/authz/errors";
import { grantsBeyondActor } from "@/server/core/authz/escalation";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import {
  TASK_DB_MESSAGES,
  applyDeactivationOwnership,
  deactivationCounts,
  endDeactivatedAssignments,
  lockDeactivation,
  lockDeactivationEmployees,
  throwTaskGuardError,
} from "../tasks/public-api";
import { rolesWithinActor } from "../access/assignment-service";
import { registeredOnly } from "../access/grants";
import {
  assertAdministratorInvariant,
  findRole,
  roleGrants,
} from "../access/repository";
import { employee, role } from "../access/schema";
import {
  deliverInvitation,
  invitationState,
  issueInvitation,
} from "./invitation-service";
import {
  activeSessionCount,
  assertEmailAvailable,
  assertEmployeeCodeAvailable,
  assertRoleWithinActor,
  type EmployeeRecord,
  findEmployeeInScope,
  hasCredentialAccount,
  revokeAllSessions,
  revokeOpenInvitation,
  uniqueViolationField,
} from "./repository";
import {
  type EmployeeListStatus,
  createEmployeeSchema,
  deactivateEmployeeSchema,
  employeeRefSchema,
  employeeStatusChangeSchema,
  PROFILE_FIELDS,
  updateEmployeeSchema,
} from "./validation";

function rethrow(e: unknown): never {
  if (e instanceof AppError) throw e;
  // Task and project-owner rules raised by the database (migration 0009).
  throwTaskGuardError(e);
  const field = uniqueViolationField(e);
  if (field === "email") {
    throw conflict("An account with this email address already exists.", {
      field,
    });
  }
  if (field === "employeeCode") {
    throw conflict("Another employee already has this employee code.", {
      field,
    });
  }
  translateDbError(e);
}

function profileOf(r: Pick<EmployeeRecord, (typeof PROFILE_FIELDS)[number]>) {
  return {
    jobTitle: r.jobTitle,
    department: r.department,
    phone: r.phone,
    employeeCode: r.employeeCode,
    startDate: r.startDate,
  };
}

// ---------------------------------------------------------------- create

export async function createEmployee(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ userId: string; invitationSent: boolean }> {
  authorize(actor, "employees.create", registry);
  const data = parseInput(createEmployeeSchema, input);

  let created: {
    userId: string;
    pending: Awaited<ReturnType<typeof issueInvitation>>;
  };
  try {
    created = await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "employees.create", registry);
      authorize(me, "employees.invite", registry);

      // Lock the role so it cannot be archived or deactivated mid-create.
      const r = await findRole(tx, data.roleId, "share");
      if (!r) throw notFound("Role not found.");
      if (r.isProtected) {
        throw forbidden("The Super Admin role cannot be assigned.");
      }
      if (!r.isActive || r.archivedAt) {
        throw conflict("Only active roles can be assigned.", {
          field: "roleId",
        });
      }
      await assertRoleWithinActor(
        tx,
        me,
        r.id,
        registry,
        "You cannot assign a role with permissions you do not hold.",
      );
      await assertEmailAvailable(tx, data.email);
      await assertEmployeeCodeAvailable(tx, data.employeeCode);

      const now = new Date();
      // No account row: the user cannot sign in until the invitation is
      // accepted and a password is set.
      const [u] = await tx
        .insert(user)
        .values({
          name: data.name,
          email: data.email,
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: user.id });
      await tx.insert(employee).values({
        userId: u.id,
        roleId: r.id,
        status: "invited",
        jobTitle: data.jobTitle,
        department: data.department,
        phone: data.phone,
        employeeCode: data.employeeCode,
        startDate: data.startDate,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      });
      const pending = await issueInvitation(tx, {
        employeeUserId: u.id,
        email: data.email,
        name: data.name,
        createdBy: actor.userId,
      });
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.created",
        entityType: "employee",
        entityId: u.id,
        after: {
          name: data.name,
          email: data.email,
          roleId: r.id,
          roleName: r.name,
          status: "invited",
          ...profileOf(data),
          invitationId: pending.invitationId,
          invitationExpiresAt: pending.expiresAt,
        },
        context: auditContext(actor),
      });
      return { userId: u.id, pending };
    });
  } catch (e) {
    rethrow(e);
  }
  const invitationSent = await deliverInvitation(
    created.pending,
    created.userId,
    actor.userId,
    auditContext(actor),
  );
  return { userId: created.userId, invitationSent };
}

/** Roles the actor may give a new employee (same rule as assignment). */
export async function listCreatableRoles(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  authorize(actor, "employees.create", registry);
  return rolesWithinActor(actor, registry);
}

// ---------------------------------------------------------------- read

export interface EmployeeDetail {
  userId: string;
  name: string;
  email: string;
  status: EmployeeRecord["status"];
  /** "invited" with an expired or missing link is shown as "expired". */
  displayStatus: EmployeeListStatus;
  isProtected: boolean;
  jobTitle: string | null;
  department: string | null;
  phone: string | null;
  employeeCode: string | null;
  startDate: string | null;
  deactivatedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  role: { id: string; name: string; isProtected: boolean };
  hasPassword: boolean;
  activeSessions: number;
  invitation: Awaited<ReturnType<typeof invitationState>>;
  /** Hints for the UI; every service re-checks on submit. */
  allowed: {
    update: boolean;
    changeEmail: boolean;
    assignRole: boolean;
    invite: boolean;
    deactivate: boolean;
    activate: boolean;
    viewActivity: boolean;
  };
}

export async function getEmployee(
  actor: Actor,
  employeeUserId: string,
  registry: Registry = appRegistry,
): Promise<EmployeeDetail> {
  const viewGrant = authorize(actor, "employees.view", registry);
  const id = parseInput(
    employeeStatusChangeSchema.shape.employeeUserId,
    employeeUserId,
  );
  const rec = await findEmployeeInScope(db, actor, viewGrant, id, registry);
  if (!rec) throw notFound("Employee not found.");
  const [r] = await db
    .select({ id: role.id, name: role.name, isProtected: role.isProtected })
    .from(role)
    .where(eq(role.id, rec.roleId));

  const self = rec.userId === actor.userId;
  const withinActor =
    grantsBeyondActor(
      actor,
      registeredOnly(await roleGrants(db, rec.roleId), registry),
      registry,
    ).length === 0;
  const manageable = !rec.isProtected && !self && withinActor;
  const hasPassword = await hasCredentialAccount(db, rec.userId);

  const invitation =
    rec.status === "invited" ? await invitationState(rec.userId) : null;
  return {
    ...rec,
    displayStatus:
      rec.status === "invited" && (!invitation || invitation.expired)
        ? "expired"
        : rec.status,
    role: r,
    hasPassword,
    activeSessions: await activeSessionCount(db, rec.userId),
    invitation,
    allowed: {
      update:
        can(actor, "employees.update", registry) &&
        (manageable || (rec.isProtected && self)),
      changeEmail:
        can(actor, "employees.update", registry) &&
        manageable &&
        rec.status === "invited",
      assignRole: can(actor, "employees.assign_role", registry) && manageable,
      invite:
        can(actor, "employees.invite", registry) &&
        manageable &&
        rec.status === "invited" &&
        !hasPassword,
      deactivate:
        can(actor, "employees.deactivate", registry) &&
        manageable &&
        rec.status !== "inactive",
      activate:
        can(actor, "employees.activate", registry) &&
        manageable &&
        rec.status === "inactive",
      viewActivity: can(actor, "employees.view_activity", registry),
    },
  };
}

// ---------------------------------------------------------------- update

/**
 * Edits name, profile fields and (while the invitation is pending) the work
 * email. Nobody edits the protected account except its holder, who may edit
 * only name and profile fields. Other employees cannot edit their own record
 * here (self-service profile editing is a later phase).
 */
export async function updateEmployee(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number; invitationRevoked: boolean }> {
  authorize(actor, "employees.update", registry);
  const data = parseInput(updateEmployeeSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "employees.update", registry);
      const viewGrant = authorize(me, "employees.view", registry);
      const target = await findEmployeeInScope(
        tx,
        me,
        viewGrant,
        data.employeeUserId,
        registry,
        true,
      );
      if (!target) throw notFound("Employee not found.");
      const self = target.userId === me.userId;

      if (target.isProtected) {
        if (!self) {
          throw forbidden(
            "Only the protected administrator can edit this account.",
          );
        }
      } else if (self) {
        throw forbidden("You cannot edit your own employee record.");
      } else {
        await assertRoleWithinActor(
          tx,
          me,
          target.roleId,
          registry,
          "This employee's role has permissions you do not hold, so you cannot edit them.",
        );
      }
      if (target.version !== data.expectedVersion) {
        throw conflict(
          "This employee was changed by someone else. Reload and try again.",
        );
      }

      const emailChanged =
        data.email !== undefined && data.email !== target.email.toLowerCase();
      if (emailChanged) {
        if (target.isProtected) {
          throw forbidden("The protected account's email cannot be changed.");
        }
        if (target.status !== "invited") {
          throw forbidden(
            "The email can only be changed while the invitation is pending.",
            { field: "email" },
          );
        }
        if (await hasCredentialAccount(tx, target.userId)) {
          throw forbidden(
            "The email can only be changed while the invitation is pending.",
            { field: "email" },
          );
        }
        await assertEmailAvailable(tx, data.email!, target.userId);
      }
      if (data.employeeCode !== target.employeeCode) {
        await assertEmployeeCodeAvailable(tx, data.employeeCode, target.userId);
      }

      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      if (data.name !== target.name) {
        before.name = target.name;
        after.name = data.name;
      }
      if (emailChanged) {
        before.email = target.email;
        after.email = data.email;
      }
      for (const f of PROFILE_FIELDS) {
        if (data[f] !== target[f]) {
          before[f] = target[f];
          after[f] = data[f];
        }
      }
      if (Object.keys(after).length === 0) {
        return {
          changed: false,
          version: target.version,
          invitationRevoked: false,
        };
      }

      const now = new Date();
      if ("name" in after || emailChanged) {
        await tx
          .update(user)
          .set({
            name: data.name,
            ...(emailChanged ? { email: data.email } : {}),
            updatedAt: now,
          })
          .where(eq(user.id, target.userId));
      }
      const version = target.version + 1;
      await tx
        .update(employee)
        .set({
          jobTitle: data.jobTitle,
          department: data.department,
          phone: data.phone,
          employeeCode: data.employeeCode,
          startDate: data.startDate,
          version,
          updatedBy: actor.userId,
          updatedAt: now,
        })
        .where(eq(employee.userId, target.userId));

      // A link sent to the old address must stop working.
      let invitationRevoked = false;
      if (emailChanged) {
        const revoked = await revokeOpenInvitation(
          tx,
          target.userId,
          actor.userId,
        );
        invitationRevoked = !!revoked;
        if (revoked) {
          after.invitationRevoked = revoked.id;
        }
      }

      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.updated",
        entityType: "employee",
        entityId: target.userId,
        before,
        after,
        context: auditContext(actor),
      });
      return { changed: true, version, invitationRevoked };
    });
  } catch (e) {
    rethrow(e);
  }
}

// ---------------------------------------------------------------- status

/**
 * Shared checks for deactivate/activate. The employee row is locked FOR
 * UPDATE here unless `lock` is false (deactivation locks it last, after the
 * projects and tasks it changes: plan lock order).
 */
async function lockForStatusChange(
  actor: Actor,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  key: "employees.deactivate" | "employees.activate",
  employeeUserId: string,
  expectedVersion: number,
  registry: Registry,
  lock = true,
) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, key, registry);
  const viewGrant = authorize(me, "employees.view", registry);
  const target = await findEmployeeInScope(
    tx,
    me,
    viewGrant,
    employeeUserId,
    registry,
    lock,
  );
  if (!target) throw notFound("Employee not found.");
  if (target.isProtected) {
    throw forbidden("The protected administrator cannot be deactivated.");
  }
  if (target.userId === me.userId) {
    throw forbidden("You cannot change your own account status.");
  }
  await assertRoleWithinActor(
    tx,
    me,
    target.roleId,
    registry,
    "This employee's role has permissions you do not hold, so you cannot change their status.",
  );
  if (target.version !== expectedVersion) {
    throw conflict(
      "This employee was changed by someone else. Reload and try again.",
    );
  }
  return { me, viewGrant, target };
}

/**
 * Removes access: status inactive, every session deleted (same transaction),
 * any open invitation revoked.
 *
 * Tasks and projects (C3), in the same transaction: projects the employee
 * owns (not archived) pass to an active replacement owner, which is
 * required then and needs projects.update with projects.view at All
 * (Projects enabled); otherwise the deactivation is refused and nothing
 * changes. Their open tasks pass to each project's owner (the replacement
 * for the projects they owned) and their current task assignments in
 * non-archived projects end. Archived projects are never changed. Project
 * team assignments stay as they are.
 *
 * Lock order (plan): actor → clients FOR SHARE → projects (owned FOR UPDATE,
 * others FOR SHARE) → tasks and task assignments FOR UPDATE → employee rows
 * last, in id order (this employee FOR UPDATE, the others FOR SHARE).
 */
export async function deactivateEmployee(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  version: number;
  sessionsRevoked: number;
  projectsTransferred: number;
}> {
  authorize(actor, "employees.deactivate", registry);
  const data = parseInput(deactivateEmployeeSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const {
        me,
        viewGrant,
        target: seen,
      } = await lockForStatusChange(
        actor,
        tx,
        "employees.deactivate",
        data.employeeUserId,
        data.expectedVersion,
        registry,
        false,
      );
      if (seen.status === "inactive") {
        throw conflict("This employee is already inactive.");
      }

      const plan = await lockDeactivation(tx, seen.userId);
      let replacement: string | null = null;
      if (plan.owned.length > 0) {
        const mayChooseOwner =
          !!grantOf(me, "projects.update", registry) &&
          grantOf(me, "projects.view", registry)?.scope === "all";
        if (!mayChooseOwner || !data.replacementOwnerUserId) {
          throw conflict(TASK_DB_MESSAGES.employeeOwnsProjects, {
            field: "replacementOwnerUserId",
            needsReplacement: true,
          });
        }
        if (data.replacementOwnerUserId === seen.userId) {
          throw conflict(
            "Choose another employee as the replacement project owner.",
            { field: "replacementOwnerUserId" },
          );
        }
        replacement = data.replacementOwnerUserId;
      }
      await lockDeactivationEmployees(tx, plan, replacement);
      // Re-read under the row lock: changed or deactivated while we waited.
      const target = await findEmployeeInScope(
        tx,
        me,
        viewGrant,
        seen.userId,
        registry,
        true,
      );
      if (!target) throw notFound("Employee not found.");
      if (target.version !== data.expectedVersion) {
        throw conflict(
          "This employee was changed by someone else. Reload and try again.",
        );
      }
      if (target.status === "inactive") {
        throw conflict("This employee is already inactive.");
      }

      const by = { userId: me.userId, context: auditContext(me) };
      const { projectsTransferred } = await applyDeactivationOwnership(
        tx,
        by,
        plan,
        replacement,
      );

      const now = new Date();
      const version = target.version + 1;
      await tx
        .update(employee)
        .set({
          status: "inactive",
          deactivatedAt: now,
          deactivatedBy: me.userId,
          version,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(employee.userId, target.userId));
      // After the status change: ending an assignment in a completed or
      // cancelled project is allowed only once the employee is ineligible.
      await endDeactivatedAssignments(tx, by, plan);
      const sessionsRevoked = await revokeAllSessions(tx, target.userId);
      const revoked = await revokeOpenInvitation(tx, target.userId, me.userId);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "employee.deactivated",
        entityType: "employee",
        entityId: target.userId,
        before: { status: target.status },
        after: {
          status: "inactive",
          sessionsRevoked,
          ...(revoked ? { invitationRevoked: revoked.id } : {}),
          ...(replacement
            ? { projectsTransferred, replacementOwnerUserId: replacement }
            : {}),
        },
        context: auditContext(me),
      });
      await assertAdministratorInvariant(tx);
      return { version, sessionsRevoked, projectsTransferred };
    });
  } catch (e) {
    rethrow(e);
  }
}

export interface DeactivationPreview {
  /** The employee owns non-archived projects: a replacement owner is required. */
  needsReplacement: boolean;
  /** The viewer may choose it (projects.update and projects.view at All). */
  canChooseReplacement: boolean;
  /** Number of those projects (viewers with projects.view at All only). */
  ownedProjects?: number;
  /** Active employees with an active role (id and name), when choosable. */
  replacementOptions: { value: string; label: string }[];
  /** Task counts (viewers with tasks.view at All only). */
  tasks?: { openTasks: number; currentAssignments: number };
}

/**
 * What a deactivation will change, for the confirmation dialog. Counts are
 * shown only to viewers allowed to see them (C3): task counts to tasks.view
 * at All, the project count to projects.view at All.
 */
export async function deactivationPreview(
  actor: Actor,
  employeeUserId: string,
  registry: Registry = appRegistry,
): Promise<DeactivationPreview> {
  authorize(actor, "employees.deactivate", registry);
  const viewGrant = authorize(actor, "employees.view", registry);
  const id = parseInput(employeeRefSchema, { employeeUserId }).employeeUserId;
  const target = await findEmployeeInScope(db, actor, viewGrant, id, registry);
  if (!target) throw notFound("Employee not found.");
  const counts = await deactivationCounts(db, target.userId);
  const projectsAll =
    grantOf(actor, "projects.view", registry)?.scope === "all";
  const canChooseReplacement =
    projectsAll && !!grantOf(actor, "projects.update", registry);
  const needsReplacement = counts.ownedProjects > 0;
  const tasksAll = grantOf(actor, "tasks.view", registry)?.scope === "all";
  let replacementOptions: { value: string; label: string }[] = [];
  if (needsReplacement && canChooseReplacement) {
    const rows = await db
      .select({ id: user.id, name: user.name })
      .from(employee)
      .innerJoin(user, eq(user.id, employee.userId))
      .innerJoin(role, eq(role.id, employee.roleId))
      .where(
        and(
          eq(employee.status, "active"),
          eq(role.isActive, true),
          isNull(role.archivedAt),
          ne(employee.userId, target.userId),
        ),
      )
      .orderBy(asc(user.name));
    replacementOptions = rows.map((r) => ({ value: r.id, label: r.name }));
  }
  return {
    needsReplacement,
    canChooseReplacement,
    ...(projectsAll ? { ownedProjects: counts.ownedProjects } : {}),
    replacementOptions,
    ...(tasksAll
      ? {
          tasks: {
            openTasks: counts.openTasks,
            currentAssignments: counts.currentAssignments,
          },
        }
      : {}),
  };
}

/**
 * Restores access. An employee who never set a password returns to
 * "invited" and needs a new invitation (sent separately, with
 * employees.invite). Sessions are not restored: they sign in again.
 */
export async function activateEmployee(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number; status: "active" | "invited" }> {
  authorize(actor, "employees.activate", registry);
  const data = parseInput(employeeStatusChangeSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { target } = await lockForStatusChange(
        actor,
        tx,
        "employees.activate",
        data.employeeUserId,
        data.expectedVersion,
        registry,
      );
      if (target.status !== "inactive") {
        throw conflict("This employee is not inactive.");
      }
      const r = await findRole(tx, target.roleId, "share");
      if (!r || !r.isActive || r.archivedAt) {
        throw conflict(
          "This employee's role is inactive or archived. Assign an active role first.",
        );
      }
      const status = (await hasCredentialAccount(tx, target.userId))
        ? ("active" as const)
        : ("invited" as const);
      const now = new Date();
      const version = target.version + 1;
      await tx
        .update(employee)
        .set({
          status,
          deactivatedAt: null,
          deactivatedBy: null,
          version,
          updatedBy: actor.userId,
          updatedAt: now,
        })
        .where(eq(employee.userId, target.userId));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.activated",
        entityType: "employee",
        entityId: target.userId,
        before: { status: "inactive" },
        after: { status },
        context: auditContext(actor),
      });
      await assertAdministratorInvariant(tx);
      return { version, status };
    });
  } catch (e) {
    rethrow(e);
  }
}
