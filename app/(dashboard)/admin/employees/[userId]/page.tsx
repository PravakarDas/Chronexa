import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/features/access/components/page-header";
import { EmployeeActivity } from "@/features/employees/components/employee-activity";
import {
  EmployeeActions,
  type EmployeeDetailData,
  EmployeeHeaderBadges,
  EmployeeProfile,
} from "@/features/employees/components/employee-detail";
import { isAppError } from "@/server/core/authz/errors";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listAssignableRoles } from "@/server/modules/access/assignment-service";
import { listEmployeeActivity } from "@/server/modules/employees/activity-service";
import { deactivationPreview, getEmployee } from "@/server/modules/employees/employee-service";

export const metadata: Metadata = { title: "Employee" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

export default async function EmployeePage({
  params,
  searchParams,
}: {
  params: Promise<{ userId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { userId } = await params;
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("employees.view");
  if (!UUID.test(userId)) notFound();

  const e = await getEmployee(actor, userId).catch((err) => {
    if (isAppError(err) && (err.code === "NOT_FOUND" || err.code === "VALIDATION")) notFound();
    throw err;
  });

  const activityPage = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const activity = e.allowed.viewActivity
    ? await listEmployeeActivity(actor, { employeeUserId: e.userId, page: activityPage }).catch((err) => {
        // view_activity at "own" scope does not cover other employees.
        if (isAppError(err) && err.code === "NOT_FOUND") return null;
        throw err;
      })
    : null;
  const assignable = e.allowed.assignRole ? await listAssignableRoles(actor) : [];
  // What deactivating would change (projects and tasks, C3); counts only for
  // viewers allowed to see them.
  const deactivation = e.allowed.deactivate ? await deactivationPreview(actor, e.userId) : null;

  const data: EmployeeDetailData = {
    userId: e.userId,
    name: e.name,
    email: e.email,
    status: e.status,
    displayStatus: e.displayStatus,
    isProtected: e.isProtected,
    isSelf: e.userId === actor.userId,
    jobTitle: e.jobTitle,
    department: e.department,
    phone: e.phone,
    employeeCode: e.employeeCode,
    startDate: e.startDate,
    deactivatedAt: e.deactivatedAt?.toISOString() ?? null,
    createdAt: e.createdAt.toISOString(),
    version: e.version,
    role: { id: e.role.id, name: e.role.name },
    hasPassword: e.hasPassword,
    activeSessions: e.activeSessions,
    invitation: e.invitation
      ? {
          expiresAt: e.invitation.expiresAt.toISOString(),
          expired: e.invitation.expired,
          lastSentAt: e.invitation.lastSentAt?.toISOString() ?? null,
          lastSendFailed: e.invitation.lastSendFailed,
        }
      : null,
    deactivation,
    allowed: {
      update: e.allowed.update,
      changeEmail: e.allowed.changeEmail,
      assignRole: e.allowed.assignRole,
      invite: e.allowed.invite,
      deactivate: e.allowed.deactivate,
      activate: e.allowed.activate,
    },
  };

  const tab = first(sp.tab) === "activity" && activity ? "activity" : "profile";

  return (
    <div className="space-y-4">
      {grant.scope === "all" && (
        <Link href="/admin/employees" className="text-sm text-muted-foreground hover:underline">
          ← Employees
        </Link>
      )}
      <PageHeader
        title={e.name}
        description={
          <span className="flex flex-col gap-2">
            <span>
              {[e.jobTitle, e.department].filter(Boolean).join(" · ") || e.email}
            </span>
            <EmployeeHeaderBadges e={data} />
          </span>
        }
      >
        <EmployeeActions e={data} assignableRoles={assignable} />
      </PageHeader>

      {activity ? (
        <Tabs defaultValue={tab}>
          <TabsList>
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
          </TabsList>
          <TabsContent value="profile" className="pt-2">
            <EmployeeProfile e={data} />
          </TabsContent>
          <TabsContent value="activity" className="pt-2">
            <EmployeeActivity
              rows={activity.rows}
              page={activity.page}
              total={activity.total}
              pageSize={activity.pageSize}
              basePath={`/admin/employees/${e.userId}`}
            />
          </TabsContent>
        </Tabs>
      ) : (
        <EmployeeProfile e={data} />
      )}
    </div>
  );
}
