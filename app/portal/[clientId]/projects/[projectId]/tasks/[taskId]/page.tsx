import { notFound } from "next/navigation";
import { PortalShell } from "@/features/portal/components/portal-shell";
import { PortalTaskDetail } from "@/features/portal/components/portal-task";
import { getPortalTask } from "@/server/modules/portal/query-service";
import { portalToken, requirePortalCompany } from "@/server/modules/portal/viewer";

export default async function PortalTaskPage({
  params,
}: {
  params: Promise<{ clientId: string; projectId: string; taskId: string }>;
}) {
  const { clientId, projectId, taskId } = await params;
  const { session, company } = await requirePortalCompany(clientId);
  // Internal, foreign and unknown tasks look the same: 404.
  const d = await getPortalTask(await portalToken(), company.id, projectId, taskId);
  if (!d) notFound();
  return (
    <PortalShell
      email={session.email}
      secondsLeft={session.secondsLeft}
      companyName={company.name}
      canSwitch={session.companies.length > 1}
    >
      <PortalTaskDetail d={d} companyPath={`/portal/${company.id}`} />
    </PortalShell>
  );
}
