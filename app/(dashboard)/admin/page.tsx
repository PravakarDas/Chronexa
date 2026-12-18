import { redirect } from "next/navigation";
import { can } from "@/server/core/authz/authorize";
import { requireStaffPage } from "@/server/core/authz/current-actor";

const PAGES = [
  ["/admin/roles", "roles.view"],
  ["/admin/employees", "employees.view"],
  ["/admin/modules", "modules.view"],
  ["/admin/audit", "audit.view"],
  ["/admin/reference-data", "settings.view"],
  ["/admin/project-statuses", "projects.manage_statuses"],
  ["/admin/task-statuses", "tasks.manage_statuses"],
] as const;

export default async function AdminIndex() {
  const actor = await requireStaffPage();
  const first = PAGES.find(([, key]) => can(actor, key));
  redirect(first ? first[0] : "/forbidden");
}
