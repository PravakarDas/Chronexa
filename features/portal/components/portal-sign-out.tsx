"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { postJson } from "@/lib/post-json";

/** Signs out, and reloads once the fixed 60-minute session has ended. */
export function PortalSignOut({ secondsLeft }: { secondsLeft: number }) {
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => window.location.reload(), (secondsLeft + 1) * 1000);
    return () => clearTimeout(timer);
  }, [secondsLeft]);

  async function signOut() {
    setPending(true);
    try {
      const { status } = await postJson("/portal/api/logout", {});
      if (status === 200) {
        // A full page load, so nothing of the signed-in pages stays in memory.
        window.location.replace("/portal");
        return;
      }
    } catch {
      // Reported below.
    }
    setPending(false);
    toast.error("Could not sign out. Please try again.");
  }

  return (
    <Button size="sm" variant="outline" onClick={signOut} disabled={pending}>
      {pending ? "Signing out…" : "Sign out"}
    </Button>
  );
}
