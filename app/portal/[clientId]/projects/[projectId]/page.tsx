import Link from "next/link";
import { notFound } from "next/navigation";
import { PortalLinkPending } from "@/features/portal/components/portal-link-pending";
import { PortalProjectDetail } from "@/features/portal/components/portal-project";
import { PortalShell } from "@/features/portal/components/portal-shell";
import { getPortalProject } from "@/server/modules/portal/query-service";
import { portalToken, requirePortalCompany } from "@/server/modules/portal/viewer";

export default async function PortalProjectPage({
  params,
}: {
  params: Promise<{ clientId: string; projectId: string }>;
}) {
  const { clientId, projectId } = await params;
  const { session, company } = await requirePortalCompany(clientId);
  // Internal, another company's and unknown projects look the same: 404.
  const p = await getPortalProject(await portalToken(), company.id, projectId);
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
