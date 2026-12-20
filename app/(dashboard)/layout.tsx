import AppSidebar from "@/components/layout/app-sidebar";
import { DashboardHeader } from "@/components/layout/dashboard-header";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { AuthProvider } from "@/contexts/auth-context";
import { PermissionsProvider } from "@/contexts/permissions-context";
import { SidebarConfigProvider } from "@/contexts/sidebar-context";
import { buildClientPermissions } from "@/server/core/authz/client-permissions";
import { requireStaffPage } from "@/server/core/authz/current-actor";
import { Suspense } from "react";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Signed in, active employee, active role; otherwise redirected. Pages
  // still check their own permission on the server.
  const actor = await requireStaffPage();
  const permissions = buildClientPermissions(actor);

  return (
    <AuthProvider>
      <PermissionsProvider value={permissions}>
        <SidebarConfigProvider>
          <SidebarProvider>
            <AppSidebar />
            <SidebarInset>
              <Suspense>
                <DashboardHeader />
              </Suspense>
              <div className="flex flex-1 flex-col gap-4 p-4 pt-0">{children}</div>
            </SidebarInset>
          </SidebarProvider>
        </SidebarConfigProvider>
      </PermissionsProvider>
    </AuthProvider>
  );
}
