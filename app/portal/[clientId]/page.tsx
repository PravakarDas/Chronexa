import { PortalShell } from "@/features/portal/components/portal-shell";
import { requirePortalCompany } from "@/server/modules/portal/viewer";

// Landing page only. Projects, tasks and hours belong to later phases.
export default async function PortalCompanyPage({ params }: { params: Promise<{ clientId: string }> }) {
  const { session, company } = await requirePortalCompany((await params).clientId);
  return (
    <PortalShell
      email={session.email}
      secondsLeft={session.secondsLeft}
      companyName={company.name}
      canSwitch={session.companies.length > 1}
    >
      <h1 className="text-2xl font-semibold tracking-tight">Welcome</h1>
      <p className="text-sm text-muted-foreground">
        You are signed in to the Client Portal of {company.name}. Your project information will appear here soon.
      </p>
    </PortalShell>
  );
}
