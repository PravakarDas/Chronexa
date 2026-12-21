import Link from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { PortalLinkPending } from "@/features/portal/components/portal-link-pending";
import { PortalShell } from "@/features/portal/components/portal-shell";
import { portalHome } from "@/server/modules/portal/session-service";
import { requirePortalSession } from "@/server/modules/portal/viewer";

export default async function PortalCompaniesPage() {
  const { email, secondsLeft, companies } = await requirePortalSession();
  if (companies.length === 1) redirect(portalHome(companies));
  return (
    <PortalShell email={email} secondsLeft={secondsLeft}>
      <h1 className="text-2xl font-semibold tracking-tight">Choose a company</h1>
      <ul className="space-y-2">
        {companies.map((c) => (
          <li key={c.id}>
            <Button
              asChild
              variant="outline"
              className="h-auto w-full justify-start py-3 text-left wrap-anywhere whitespace-normal"
            >
              <Link href={`/portal/${c.id}`}>
                {c.name}
                <PortalLinkPending />
              </Link>
            </Button>
          </li>
        ))}
      </ul>
    </PortalShell>
  );
}
