import { PortalVerify } from "@/features/portal/components/portal-verify";

// Opening this page does nothing with the link, so mail scanners cannot use
// it up. The token is in the URL fragment, which never reaches the server;
// only the button posts it to /portal/api/verify.
export default function PortalVerifyPage() {
  return <PortalVerify />;
}
