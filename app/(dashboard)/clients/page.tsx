import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/features/access/components/page-header";
import { ClientsTable } from "@/features/clients/components/clients-table";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { clientFilterOptions, listClients } from "@/server/modules/clients/client-service";
import {
  CLIENT_LIST_STATUSES,
  CLIENT_SORTS,
  CLIENT_TYPES,
  type ClientListStatus,
  type ClientSort,
} from "@/server/modules/clients/validation";

export const metadata: Metadata = { title: "Clients" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
function oneOf<T extends string>(list: readonly T[], v: string | undefined): T | undefined {
  return v && (list as readonly string[]).includes(v) ? (v as T) : undefined;
}

export default async function ClientsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("clients.view");
  const page = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const country = first(sp.country);
  const marketplace = first(sp.marketplace);

  const data = await listClients(actor, {
    search: first(sp.q)?.slice(0, 100) || undefined,
    status: oneOf<ClientListStatus>(CLIENT_LIST_STATUSES, first(sp.status)),
    countryCode: country && /^[A-Z]{2}$/.test(country) ? country : undefined,
    marketplaceId: marketplace && UUID_RE.test(marketplace) ? marketplace : undefined,
    type: oneOf(CLIENT_TYPES, first(sp.type)),
    sort: oneOf<ClientSort>(CLIENT_SORTS, first(sp.sort)),
    dir: first(sp.dir) === "desc" ? "desc" : "asc",
    page,
  });
  const options = await clientFilterOptions(actor);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Clients"
        description={
          grant.scope === "all"
            ? "Client companies and individuals."
            : grant.scope === "assigned"
              ? "Clients you own, and clients of projects you own or are assigned to (view only)."
              : "Clients you own."
        }
      >
        {can(actor, "clients.create") && (
          <Button asChild>
            <Link href="/clients/new">New client</Link>
          </Button>
        )}
      </PageHeader>
      <ClientsTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        countries={options.countries}
        marketplaces={options.marketplaces}
        showContactEmail={canField(actor, "clients", "contact_details", "read")}
      />
    </div>
  );
}
