"use client";

import { Button } from "@/components/ui/button";
import type { RoleCapabilities } from "@/server/modules/access/role-service";
import { type LifecycleRole, useRoleLifecycle } from "./role-lifecycle";

export function RoleHeaderActions({ role, capabilities }: { role: LifecycleRole; capabilities: RoleCapabilities }) {
  const lifecycle = useRoleLifecycle();
  const c = capabilities;
  if (!c.duplicate && !c.toggleActive && !c.archive && !c.restore) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {c.duplicate && (
        <Button variant="outline" onClick={() => lifecycle.duplicate(role)}>
          Duplicate
        </Button>
      )}
      {c.toggleActive && (
        <Button variant="outline" onClick={() => lifecycle.open(role.isActive ? "deactivate" : "activate", role)}>
          {role.isActive ? "Deactivate" : "Activate"}
        </Button>
      )}
      {c.archive && (
        <Button variant="outline" onClick={() => lifecycle.open("archive", role)}>
          Archive
        </Button>
      )}
      {c.restore && (
        <Button variant="outline" onClick={() => lifecycle.open("restore", role)}>
          Restore
        </Button>
      )}
      {lifecycle.dialogs}
    </div>
  );
}
