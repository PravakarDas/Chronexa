import type { Metadata } from "next";
import { AuditTable } from "@/features/access/components/audit-table";
import { PageHeader } from "@/features/access/components/page-header";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listAuditEntries } from "@/server/modules/audit/service";

export const metadata: Metadata = { title: "Audit log" };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

/** Only well-formed filters reach the service; anything else is ignored. */
function readFilters(sp: Record<string, string | string[] | undefined>) {
  const f: Record<string, string> = {};
  const action = first(sp.action);
  if (action && /^[a-z_.]{1,100}$/.test(action)) f.action = action;
  const from = first(sp.from);
  if (from && DATE.test(from)) f.from = `${from}T00:00:00.000Z`;
  const to = first(sp.to);
  if (to && DATE.test(to)) f.to = `${to}T23:59:59.999Z`;
  const related = first(sp.relatedRoleId);
  if (related && UUID.test(related)) f.relatedRoleId = related;
  return f;
}

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("audit.view");
  const filters = readFilters(sp);
  const page = Math.min(100_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const data = await listAuditEntries(actor, { ...filters, page });

  return (
    <div className="space-y-4">
      <PageHeader
        title="Audit log"
        description={
          grant.scope === "own"
            ? "Actions you performed. Times are in UTC."
            : "Every recorded access change. Entries cannot be edited or deleted. Times are in UTC."
        }
      />
      <AuditTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        filters={filters}
        canExport={can(actor, "audit.export")}
      />
    </div>
  );
}
