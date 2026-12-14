import type { Metadata } from "next";
import { ModuleToggles } from "@/features/access/components/module-toggles";
import { PageHeader } from "@/features/access/components/page-header";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listModules } from "@/server/modules/access/module-service";

export const metadata: Metadata = { title: "Modules" };

export default async function ModulesPage() {
  const { actor } = await requirePagePermission("modules.view");
  const modules = await listModules(actor);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Modules"
        description="Company-wide switches. Core modules are always on. Disabling a module blocks it for everyone and keeps its data and role permissions."
      />
      <ModuleToggles modules={modules} canManage={can(actor, "modules.manage")} />
    </div>
  );
}
