import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FinanceWidget } from "@/features/finance/components/finance-widget";
import { OwnCommissionsWidget, PendingTagsWidget } from "@/features/tags/components/tag-widgets";
import { MyTasksWidget } from "@/features/tasks/components/my-tasks-widget";
import { MyTimeWidget } from "@/features/timesheets/components/my-time-widget";
import { companyToday } from "@/lib/company-time";
import { can, grantOf } from "@/server/core/authz/authorize";
import { requireStaffPage } from "@/server/core/authz/current-actor";
import { canField } from "@/server/core/authz/fields";
import { cashReport } from "@/server/modules/finance/report-service";
import { myCommissions, pendingTags } from "@/server/modules/tags/report-service";
import { myTaskSummary, taskWorkload } from "@/server/modules/tasks/report-service";
import { dashboardTimeSummary } from "@/server/modules/timesheets/report-service";
import Link from "next/link";

// Home: the areas this user can open and, with the Tasks module and
// tasks.view, their tasks (open, overdue, due within 7 days in company
// time) and the workload of the tasks they can see; with timesheets.view,
// their time today and this week (and the team's, with view_reports at a
// scope wider than Own); with finance.view_reports and a readable amount
// group, this month's cash and costs; with tags.view, the pending tags they
// can see; with tags.view_own_commissions, their own commissions this month.
// Every count and amount is scoped.
const AREAS = [
  { href: "/clients", title: "Clients", description: "Client companies, individuals and their contacts.", permission: "clients.view" },
  { href: "/projects", title: "Projects", description: "Client projects, their teams and progress.", permission: "projects.view" },
  { href: "/tasks", title: "Tasks", description: "Tasks, subtasks, dependencies and milestones.", permission: "tasks.view" },
  { href: "/timesheets", title: "Timesheets", description: "Time entries, planned hours and time reports.", permission: "timesheets.view" },
  { href: "/finance", title: "Finance", description: "Payments, pricing, fees, costs and finance reports.", permission: "finance.view" },
  { href: "/tags", title: "Tags", description: "Zoho customer tags and their commissions.", permission: "tags.view" },
  { href: "/tags/commissions", title: "My commissions", description: "Your own share of tag commissions.", permission: "tags.view_own_commissions" },
  { href: "/admin/roles", title: "Roles", description: "Roles and their permissions.", permission: "roles.view" },
  { href: "/admin/employees", title: "Employees", description: "Employee role assignments.", permission: "employees.view" },
  { href: "/admin/modules", title: "Modules", description: "Company-wide module switches.", permission: "modules.view" },
  { href: "/admin/audit", title: "Audit log", description: "Who changed what, and when.", permission: "audit.view" },
  { href: "/admin/reference-data", title: "Reference data", description: "Countries, marketplaces, payment methods and contact channels.", permission: "settings.view" },
];

export default async function DashboardPage() {
  const actor = await requireStaffPage();
  const areas = AREAS.filter((a) => can(actor, a.permission));
  const taskGrant = grantOf(actor, "tasks.view");
  const [mine, workload] = taskGrant
    ? await Promise.all([
        myTaskSummary(actor),
        // A workload of one's own tasks only says nothing new.
        taskGrant.scope === "own" ? Promise.resolve(null) : taskWorkload(actor),
      ])
    : [null, null];
  const time = can(actor, "timesheets.view") ? await dashboardTimeSummary(actor) : null;
  const today = companyToday();
  const month = today.slice(0, 7);
  const figuresRead = ["revenue", "fees", "costs"].some((g) => canField(actor, "finance", g, "read"));
  const finance =
    can(actor, "finance.view_reports") && figuresRead
      ? await cashReport(actor, { groupBy: "month", from: `${month}-01`, to: today })
      : null;
  const [pending, own] = await Promise.all([
    can(actor, "tags.view") ? pendingTags(actor) : null,
    can(actor, "tags.view_own_commissions") ? myCommissions(actor, { from: `${month}-01`, to: today }) : null,
  ]);

  return (
    <div className="space-y-6 px-4 py-4 lg:px-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-bold tracking-tight">Welcome, {actor.name}</h1>
        <p className="text-muted-foreground">
          Signed in with the role <Badge variant="secondary">{actor.role?.name}</Badge>
        </p>
      </div>
      {time && <MyTimeWidget data={time} />}
      {mine && <MyTasksWidget mine={mine} workload={workload} />}
      {finance && (
        <FinanceWidget month={month} figures={finance.rows[0] ?? null} companyWide={finance.companyWide} />
      )}
      {pending && <PendingTagsWidget data={pending} />}
      {own && <OwnCommissionsWidget month={month} totals={own.totals} />}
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
