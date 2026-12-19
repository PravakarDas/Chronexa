import { requirePagePermission } from "@/server/core/authz/current-actor";

// Access to every finance page is decided here, before anything is rendered
// or streamed: finance.view with the Finance module (and so Projects)
// enabled. Each page then checks its own section (requireFinanceSection).
// No loading.tsx in this segment: see the Timesheets layout.
export default async function FinanceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePagePermission("finance.view");
  return <div className="space-y-6 px-4 py-4 lg:px-6">{children}</div>;
}
