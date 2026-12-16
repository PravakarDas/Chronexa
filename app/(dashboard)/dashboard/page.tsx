import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { can } from "@/server/core/authz/authorize";
import { requireStaffPage } from "@/server/core/authz/current-actor";
import Link from "next/link";

// Placeholder home until business modules (projects, timesheets, finance)
// exist. Shows only the areas this user can open.
const AREAS = [
  { href: "/clients", title: "Clients", description: "Client companies, individuals and their contacts.", permission: "clients.view" },
  { href: "/projects", title: "Projects", description: "Client projects, their teams and progress.", permission: "projects.view" },
  { href: "/admin/roles", title: "Roles", description: "Roles and their permissions.", permission: "roles.view" },
  { href: "/admin/employees", title: "Employees", description: "Employee role assignments.", permission: "employees.view" },
  { href: "/admin/modules", title: "Modules", description: "Company-wide module switches.", permission: "modules.view" },
  { href: "/admin/audit", title: "Audit log", description: "Who changed what, and when.", permission: "audit.view" },
  { href: "/admin/reference-data", title: "Reference data", description: "Countries, marketplaces and contact channels.", permission: "settings.view" },
];

export default async function DashboardPage() {
  const actor = await requireStaffPage();
  const areas = AREAS.filter((a) => can(actor, a.permission));

  return (
    <div className="space-y-6 px-4 py-4 lg:px-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold tracking-tight">Welcome, {actor.name}</h1>
        <p className="text-muted-foreground">
          Signed in with the role <Badge variant="secondary">{actor.role?.name}</Badge>
        </p>
      </div>
      {areas.length ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {areas.map((a) => (
            <Link
              key={a.href}
              href={a.href}
              className="rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Card className="h-full transition-colors hover:bg-muted/50">
                <CardHeader>
                  <CardTitle>{a.title}</CardTitle>
                  <CardDescription>{a.description}</CardDescription>
                </CardHeader>
              </Card>
            </Link>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No areas are available to your role yet. Business modules will appear here as they are added.
        </p>
      )}
    </div>
  );
}
