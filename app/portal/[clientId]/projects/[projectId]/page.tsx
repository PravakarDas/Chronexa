import Link from "next/link";
import { notFound } from "next/navigation";
import { PortalLinkPending } from "@/features/portal/components/portal-link-pending";
import { PortalProjectDetail } from "@/features/portal/components/portal-project";
import { PortalShell } from "@/features/portal/components/portal-shell";
import { getPortalProject } from "@/server/modules/portal/query-service";
import { pageParam, portalToken, requirePortalCompany } from "@/server/modules/portal/viewer";

export default async function PortalProjectPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string; projectId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { clientId, projectId } = await params;
  const { session, company } = await requirePortalCompany(clientId);
  // Internal, another company's and unknown projects look the same: 404.
  const page = pageParam((await searchParams).page);
  const p = await getPortalProject(await portalToken(), company.id, projectId, page);
  if (!p) notFound();
  return (
    <PortalShell
      email={session.email}
      secondsLeft={session.secondsLeft}
      companyName={company.name}
      canSwitch={session.companies.length > 1}
    >
      <Link
        href={`/portal/${company.id}`}
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:underline"
      >
        ← All projects
        <PortalLinkPending />
      </Link>
      <PortalProjectDetail p={p} companyPath={`/portal/${company.id}`} />
    </PortalShell>
  );
}
