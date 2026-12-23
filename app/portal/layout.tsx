import type { Metadata } from "next";

// Nothing of the staff application is loaded here: no AuthProvider, no
// permissions. This layout checks nothing; every protected page does
// (server/modules/portal/viewer.ts).
export const metadata: Metadata = {
  title: "Client Portal | Chronexa",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default function PortalLayout({ children }: { children: React.ReactNode }) {
  return children;
}
