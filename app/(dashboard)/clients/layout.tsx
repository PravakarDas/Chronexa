import { requireStaffPage } from "@/server/core/authz/current-actor";

// Every clients page also checks its own permission; this only requires an
// active staff member. Client accounts (future portal) never reach here.
export default async function ClientsLayout({ children }: { children: React.ReactNode }) {
  await requireStaffPage();
  return <div className="space-y-6 px-4 py-4 lg:px-6">{children}</div>;
}
