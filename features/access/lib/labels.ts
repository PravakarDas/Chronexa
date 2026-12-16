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
  "client.created": "Client created",
  "client.updated": "Client details changed",
  "client.owner_changed": "Client owner changed",
  "client.activated": "Client activated",
  "client.deactivated": "Client deactivated",
  "client.archived": "Client archived",
  "client.restored": "Client restored",
  "client.contact_added": "Contact added",
  "client.contact_updated": "Contact changed",
  "client.contact_deactivated": "Contact deactivated",
  "client.contact_reactivated": "Contact reactivated",
  "client.primary_contact_changed": "Primary contact changed",
  "country.activated": "Country activated",
  "country.deactivated": "Country deactivated",
  "reference_item.created": "Reference item created",
  "reference_item.updated": "Reference item changed",
  "reference_item.activated": "Reference item activated",
  "reference_item.deactivated": "Reference item deactivated",
  "reference_item.archived": "Reference item archived",
  "reference_item.restored": "Reference item restored",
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
