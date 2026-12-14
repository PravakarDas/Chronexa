import { AdminNav } from "@/features/access/components/admin-nav";
import { requireStaffPage } from "@/server/core/authz/current-actor";

// Every admin page also checks its own permission; this only requires an
// active staff member and renders the shared navigation.
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  await requireStaffPage();
  return (
    <div className="space-y-6 px-4 py-4 lg:px-6">
      <AdminNav />
      {children}
    </div>
  );
}
