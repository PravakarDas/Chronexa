import { notFound } from "next/navigation";
import { PortalProjects } from "@/features/portal/components/portal-projects";
import { PortalShell } from "@/features/portal/components/portal-shell";
import { listPortalProjects } from "@/server/modules/portal/query-service";
import { portalToken, requirePortalCompany } from "@/server/modules/portal/viewer";

/** Dashboard of one company: its client-visible projects. */
export default async function PortalCompanyPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { session, company } = await requirePortalCompany((await params).clientId);
  const page = Number.parseInt(String((await searchParams).page), 10) || 1;
  // Checks the access again; null only if it ended this very moment.
  const list = await listPortalProjects(await portalToken(), company.id, page);
  if (!list) notFound();
  return (
    <PortalShell
      email={session.email}
      secondsLeft={session.secondsLeft}
      companyName={company.name}
      canSwitch={session.companies.length > 1}
    >
      <div>
        <h1 className="text-2xl font-semibold tracking-tight break-words">{company.name}</h1>
        <p className="text-sm text-muted-foreground">Your projects and their progress.</p>
      </div>
      <PortalProjects basePath={`/portal/${company.id}`} list={list} />
    </PortalShell>
  );
}
