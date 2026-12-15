// Employee management: create (with invitation), read, edit profile,
// deactivate and activate. Role changes stay in access/assignment-service
// (assignRole). Every mutation re-reads the actor under lock (lockActor),
// applies the escalation rules, writes an audit entry in the same
// transaction, and uses optimistic locking (employee.version).
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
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
  employeeStatusChangeSchema,
  PROFILE_FIELDS,
  updateEmployeeSchema,
} from "./validation";

function rethrow(e: unknown): never {
  if (e instanceof AppError) throw e;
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

/** Shared checks for deactivate/activate. */
async function lockForStatusChange(
  actor: Actor,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  key: "employees.deactivate" | "employees.activate",
  employeeUserId: string,
  expectedVersion: number,
  registry: Registry,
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
    true,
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
  return target;
}

/**
 * Removes access: status inactive, every session deleted (same transaction),
 * any open invitation revoked.
 */
export async function deactivateEmployee(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number; sessionsRevoked: number }> {
  authorize(actor, "employees.deactivate", registry);
  const data = parseInput(employeeStatusChangeSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const target = await lockForStatusChange(
        actor,
        tx,
        "employees.deactivate",
        data.employeeUserId,
        data.expectedVersion,
        registry,
      );
      if (target.status === "inactive") {
        throw conflict("This employee is already inactive.");
      }
      const now = new Date();
      const version = target.version + 1;
      await tx
        .update(employee)
        .set({
          status: "inactive",
          deactivatedAt: now,
          deactivatedBy: actor.userId,
          version,
          updatedBy: actor.userId,
          updatedAt: now,
        })
        .where(eq(employee.userId, target.userId));
      const sessionsRevoked = await revokeAllSessions(tx, target.userId);
      const revoked = await revokeOpenInvitation(
        tx,
        target.userId,
        actor.userId,
      );
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.deactivated",
        entityType: "employee",
        entityId: target.userId,
        before: { status: target.status },
        after: {
          status: "inactive",
          sessionsRevoked,
          ...(revoked ? { invitationRevoked: revoked.id } : {}),
        },
        context: auditContext(actor),
      });
      await assertAdministratorInvariant(tx);
      return { version, sessionsRevoked };
    });
  } catch (e) {
    rethrow(e);
  }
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
      const target = await lockForStatusChange(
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
