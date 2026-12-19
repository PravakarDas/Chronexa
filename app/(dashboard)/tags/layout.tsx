import { requireTagSection } from "@/features/tags/lib/section";

// Access to the Tags area is decided here, before anything is rendered or
// streamed: any of its sections (a developer may have only their own
// commissions) with the module enabled. Each page then checks its own
// section. No loading.tsx in this segment: see the Timesheets layout.
export default async function TagsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requireTagSection();
  return <div className="space-y-6 px-4 py-4 lg:px-6">{children}</div>;
}
