"use client";

import { Loader2 } from "lucide-react";
import { useLinkStatus } from "next/link";

/**
 * Put inside a Link: shows that its page is loading. The portal has no
 * loading.tsx, because that would send a 200 before access is checked.
 */
export function PortalLinkPending() {
  const { pending } = useLinkStatus();
  return (
    <span role="status" className="inline-flex">
      {pending && (
        <>
          <Loader2 className="size-4 animate-spin" aria-hidden />
          <span className="sr-only">Loading…</span>
        </>
      )}
    </span>
  );
}
