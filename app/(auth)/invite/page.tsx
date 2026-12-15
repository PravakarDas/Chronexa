import type { Metadata } from "next";
import { AcceptInvitation } from "@/features/auth/components/accept-invitation";

// The token is in the URL fragment; the page reads it client-side, removes
// it from the address bar and posts it to /api/invitations/*.
export const metadata: Metadata = { title: "Activate your account", referrer: "no-referrer", robots: { index: false } };

export default function InvitePage() {
  return <AcceptInvitation />;
}
