import type { Scope } from "@/server/core/registry/types";

export const SCOPE_LABELS: Record<Scope, string> = {
  own: "Own",
  assigned: "Assigned",
  all: "All",
};

export const SCOPE_HELP: Record<Scope, string> = {
  own: "Only records that belong to the user.",
  assigned: "Records assigned to the user, plus their own.",
  all: "Every record.",
};

const ACTION_LABELS: Record<string, string> = {
  "access.bootstrap": "Protected administrator configured",
  "role.created": "Role created",
  "role.duplicated": "Role duplicated",
  "role.updated": "Role details changed",
  "role.permissions_changed": "Role permissions changed",
  "role.activated": "Role activated",
  "role.deactivated": "Role deactivated",
  "role.archived": "Role archived",
  "role.restored": "Role restored",
  "employee.role_assigned": "Employee role changed",
  "employee.created": "Employee created",
  "employee.updated": "Employee details changed",
  "employee.deactivated": "Employee deactivated",
  "employee.activated": "Employee activated",
  "employee.invitation_sent": "Invitation sent",
  "employee.invitation_send_failed": "Invitation email failed",
  "employee.invitation_resent": "New invitation issued",
  "employee.invitation_revoked": "Invitation cancelled",
  "employee.invitation_accepted": "Invitation accepted",
  "employee.password_reset": "Password reset",
  "module.enabled": "Module enabled",
  "module.disabled": "Module disabled",
  "audit.exported": "Audit log exported",
};

export const AUDIT_ACTIONS = Object.keys(ACTION_LABELS);

export function auditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/** Explicit UTC display (no display timezone is configured yet). */
export function formatUtc(value: Date | string): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return (
    new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
    }).format(d) + " UTC"
  );
}
