"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCan } from "@/contexts/permissions-context";
import { cn } from "@/lib/utils";

const LINKS = [
  { href: "/admin/roles", label: "Roles", permission: "roles.view" },
  { href: "/admin/employees", label: "Employees", permission: "employees.view" },
  { href: "/admin/modules", label: "Modules", permission: "modules.view" },
  { href: "/admin/audit", label: "Audit log", permission: "audit.view" },
  { href: "/admin/reference-data", label: "Reference data", permission: "settings.view" },
  { href: "/admin/project-statuses", label: "Project statuses", permission: "projects.manage_statuses" },
  { href: "/admin/task-statuses", label: "Task statuses", permission: "tasks.manage_statuses" },
];

export function AdminNav() {
  const pathname = usePathname();
  const can = useCan();
  const links = LINKS.filter((l) => can(l.permission));
  if (links.length < 2) return null;
  return (
    <nav aria-label="Administration" className="flex gap-1 border-b">
      {links.map((l) => {
        const active = pathname === l.href || pathname.startsWith(`${l.href}/`);
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}
