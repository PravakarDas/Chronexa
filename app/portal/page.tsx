import { redirect } from "next/navigation";
import { PortalLogin } from "@/features/portal/components/portal-login";
import { portalHome } from "@/server/modules/portal/session-service";
import { getPortalSession } from "@/server/modules/portal/viewer";

export default async function PortalLoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getPortalSession();
  if (session) redirect(portalHome(session.companies));
  return <PortalLogin ended={(await searchParams).ended === "1"} />;
}
