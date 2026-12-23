"use client";

import { Button } from "@/components/ui/button";
import { useServerAction } from "@/features/access/lib/use-server-action";
import type { ActionResult } from "@/server/core/action-result";
import type { RecordVisibility } from "@/server/modules/projects/schema";

/**
 * Shows one record in the client portal or hides it. Offered only to people
 * who may; the server checks the permission again.
 */
export function VisibilityToggle({
  name,
  visibility,
  onChange,
}: {
  /** The record's name, for screen readers. */
  name: string;
  visibility: RecordVisibility;
  onChange: (visibility: RecordVisibility) => Promise<ActionResult<unknown>>;
}) {
  const { run, isPending } = useServerAction();
  const shown = visibility === "client_visible";
  const label = shown ? "Hide from client" : "Show to client";
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={isPending}
      aria-label={`${label}: ${name}`}
      onClick={() =>
        run(() => onChange(shown ? "internal" : "client_visible"), {
          success: shown ? "Hidden from the client." : "Visible to the client.",
        })
      }
    >
      {label}
    </Button>
  );
}
